import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NangoKernel } from "@nango/kernel";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  BuiltinExecutor,
  LocalAuthManager,
  RuntimeGateway,
  WorkspaceManager,
  createReactStrategy,
} from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "nango-gw-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const makeTextModel = (reply: string) =>
  new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "text-start" as const, id: "t1" },
          { type: "text-delta" as const, id: "t1", delta: reply },
          { type: "text-end" as const, id: "t1" },
          {
            type: "finish" as const,
            finishReason: { unified: "stop" as const, raw: "stop" },
            usage: {
              inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 3, text: 3, reasoning: 0 },
            },
          },
        ],
      }),
    }),
  });

describe("LocalAuthManager & RuntimeGateway (HTTP + WebSocket)", () => {
  it("enforces local login protection and handles WS RPC, event streaming, and client_tool round-trip", async () => {
    const root = makeTemp();
    const dataDir = join(root, "data");
    const spaceDir = join(root, "NangoSpace");

    const kernel = new NangoKernel({ dataDir });
    const workspace = new WorkspaceManager(spaceDir);
    const auth = new LocalAuthManager(dataDir);

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => makeTextModel("HELLO_FROM_GATEWAY"),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const gw = new RuntimeGateway({ kernel, workspace, auth });
    const { url, wsUrl } = await gw.start(0);

    try {
      // 1. Unauthenticated requests are blocked (except /api/health & /api/auth/*)
      expect((await fetch(`${url}/api/health`)).status).toBe(200);
      expect((await fetch(`${url}/api/workspace`)).status).toBe(401);
      expect((await fetch(`${url}/api/board`)).status).toBe(401);

      const statusBefore = (await (await fetch(`${url}/api/auth/status`)).json()) as {
        initialized: boolean;
        authenticated: boolean;
      };
      expect(statusBefore).toEqual({ initialized: false, authenticated: false });

      // 2. First-time setup & password login
      const setupRes = await fetch(`${url}/api/auth/setup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Gavin", password: "my-secret-pass" }),
      });
      expect(setupRes.status).toBe(200);
      expect(((await setupRes.json()) as { displayName?: string }).displayName).toBe("Gavin");

      // Wrong password fails
      const badLogin = await fetch(`${url}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "wrong-password" }),
      });
      expect(badLogin.status).toBe(401);

      // Correct password succeeds & returns Bearer token + 7-day persistent HttpOnly cookie
      const loginRes = await fetch(`${url}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "my-secret-pass" }),
      });
      expect(loginRes.status).toBe(200);
      expect(loginRes.headers.get("set-cookie") ?? "").toContain("Max-Age=604800");
      const { token } = (await loginRes.json()) as { token: string };

      // Unauthenticated /api/auth/status hides displayName; authenticated request returns it
      const anonStatus = (await (await fetch(`${url}/api/auth/status`)).json()) as {
        displayName?: string;
      };
      expect(anonStatus.displayName).toBeUndefined();
      const authStatus = (await (
        await fetch(`${url}/api/auth/status`, { headers: { authorization: `Bearer ${token}` } })
      ).json()) as { displayName?: string };
      expect(authStatus.displayName).toBe("Gavin");

      // Authenticated REST succeeds
      const wsInfo = await fetch(`${url}/api/workspace`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(wsInfo.status).toBe(200);

      // 3. Unauthenticated WS rejected
      const unauthWsStatus = await new Promise<number>((resolve) => {
        const badWs = new WebSocket(wsUrl);
        badWs.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      });
      expect(unauthWsStatus).toBe(401);

      // 4. Authenticated WS: session.create + run.start + streaming events + client_tool RPC
      const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const received: Array<Record<string, unknown>> = [];
      ws.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        received.push(msg);
        // Simulate UI handling client_tool.request (e.g. propose_page_edit)
        if (msg.type === "client_tool.request") {
          ws.send(
            JSON.stringify({
              type: "client_tool.result",
              callId: msg.callId,
              ok: true,
              result: { appliedFields: ["name"], highlightSave: true },
            }),
          );
        }
      });

      const waitForMsg = (pred: (m: Record<string, unknown>) => boolean, timeoutMs = 5000) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const existing = received.find(pred);
          if (existing) return resolve(existing);
          const timer = setTimeout(
            () => reject(new Error("Timed out waiting for WS message")),
            timeoutMs,
          );
          const check = () => {
            const hit = received.find(pred);
            if (hit) {
              clearTimeout(timer);
              ws.off("message", check);
              resolve(hit);
            }
          };
          ws.on("message", check);
        });

      // ping -> pong
      ws.send(JSON.stringify({ type: "ping" }));
      await waitForMsg((m) => m.type === "pong");

      // session.create rejects nonexistent workingDir (I-2 / D4)
      ws.send(
        JSON.stringify({
          type: "session.create",
          requestId: "r_bad_wd",
          workingDir: join(root, "does-not-exist-dir"),
        }),
      );
      const badWdAck = await waitForMsg((m) => m.type === "rpc.ack" && m.requestId === "r_bad_wd");
      expect(badWdAck.ok).toBe(false);
      expect(badWdAck.code).toBe("INVALID_STATE");

      // session.create
      ws.send(JSON.stringify({ type: "session.create", requestId: "r1" }));
      const sesAck = await waitForMsg((m) => m.type === "rpc.ack" && m.requestId === "r1");
      const sessionId = (sesAck.data as { session: { id: string } }).session.id;

      // run.start with workspaceContext -> streams text.delta & text.message
      ws.send(
        JSON.stringify({
          type: "run.start",
          requestId: "r2",
          sessionId,
          goal: "Say hello",
          workspaceContext: { view: "agent-editor", resourceType: "agent", resourceId: "analyst" },
        }),
      );
      await waitForMsg((m) => m.type === "rpc.ack" && m.requestId === "r2");
      expect(gw.getWorkspaceContext(sessionId)?.resourceType).toBe("agent");

      await waitForMsg(
        (m) => m.type === "event" && (m.event as { type: string }).type === "text.message",
      );
      await kernel.waitForIdle();

      // Bidirectional client_tool RPC (backend -> UI -> backend)
      const clientToolRes = await gw.invokeClientTool({
        sessionId,
        taskId: "tsk_1",
        name: "propose_page_edit",
        args: { resourceType: "agent", draftData: { name: "Updated" } },
      });
      expect(clientToolRes).toEqual({ appliedFields: ["name"], highlightSave: true });

      ws.close();

      // 5. Logout revokes token persistently across fresh LocalAuthManager instance
      const logoutRes = await fetch(`${url}/api/auth/logout`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(logoutRes.status).toBe(200);
      expect(
        (await fetch(`${url}/api/workspace`, { headers: { authorization: `Bearer ${token}` } }))
          .status,
      ).toBe(401);
      const restartedAuth = new LocalAuthManager(dataDir);
      expect(restartedAuth.verifyToken(token)).toBe(false);

      // 6. Multi-socket session scoping: events and client_tool.request route strictly to owning socket
      const token2 = restartedAuth.login("my-secret-pass");
      const openWs = async () => {
        const s = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token2)}`);
        const msgs: Array<Record<string, unknown>> = [];
        s.on("message", (d) => msgs.push(JSON.parse(d.toString()) as Record<string, unknown>));
        await new Promise<void>((res, rej) => {
          s.once("open", () => res());
          s.once("error", rej);
        });
        return { s, msgs };
      };
      const waitOn = (
        s: WebSocket,
        msgs: Array<Record<string, unknown>>,
        pred: (m: Record<string, unknown>) => boolean,
      ) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const hit = msgs.find(pred);
          if (hit) return resolve(hit);
          const timer = setTimeout(() => reject(new Error("WS wait timeout")), 5000);
          const check = () => {
            const h = msgs.find(pred);
            if (h) {
              clearTimeout(timer);
              s.off("message", check);
              resolve(h);
            }
          };
          s.on("message", check);
        });

      const a = await openWs();
      const b = await openWs();
      a.s.on("message", (d) => {
        const m = JSON.parse(d.toString()) as Record<string, unknown>;
        if (m.type === "client_tool.request") {
          a.s.send(
            JSON.stringify({
              type: "client_tool.result",
              callId: m.callId,
              ok: true,
              result: { owner: "A" },
            }),
          );
        }
      });

      a.s.send(JSON.stringify({ type: "session.create", requestId: "sa" }));
      const saAck = await waitOn(a.s, a.msgs, (m) => m.type === "rpc.ack" && m.requestId === "sa");
      const sesA = (saAck.data as { session: { id: string } }).session.id;

      b.s.send(JSON.stringify({ type: "session.create", requestId: "sb" }));
      const sbAck = await waitOn(b.s, b.msgs, (m) => m.type === "rpc.ack" && m.requestId === "sb");
      const sesB = (sbAck.data as { session: { id: string } }).session.id;

      a.s.send(JSON.stringify({ type: "run.start", requestId: "ra", sessionId: sesA, goal: "Hi" }));
      await waitOn(a.s, a.msgs, (m) => m.type === "event");
      await kernel.waitForIdle();

      const ct = await gw.invokeClientTool({
        sessionId: sesA,
        taskId: "tsk_a",
        name: "propose_page_edit",
        args: {},
      });
      expect(ct).toEqual({ owner: "A" });
      expect(b.msgs.some((m) => m.type === "event")).toBe(false);
      expect(b.msgs.some((m) => m.type === "client_tool.request")).toBe(false);
      expect(sesA).not.toBe(sesB);

      // 7. Cross-user isolation: resources owned by 'bob' are hidden/denied from 'local' caller
      const unsub = await openWs();
      const bobSes = kernel.createSession({ userId: "bob" });
      const bobTask = kernel.submitTask({
        sessionId: bobSes.id,
        userId: "bob",
        title: "Bob private",
        goal: "Private",
      });
      await kernel.waitForIdle();
      // Even an event emitted without userId must fail closed and never leak to another user's unsubscribed socket.
      kernel.emit("event", {
        type: "text.delta",
        runId: "run_leak",
        taskId: bobTask.id,
        sessionId: bobSes.id,
        stepNo: 1,
        seq: 99,
        timestamp: new Date().toISOString(),
        payload: { text: "secret" },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(unsub.msgs.some((m) => m.type === "event")).toBe(false);

      const localSessionsRes = await fetch(`${url}/api/sessions`, {
        headers: { authorization: `Bearer ${token2}` },
      });
      const localSessions = (await localSessionsRes.json()) as { items: Array<{ id: string }> };
      expect(localSessions.items.some((s) => s.id === bobSes.id)).toBe(false);

      const localBoardRes = await fetch(`${url}/api/board`, {
        headers: { authorization: `Bearer ${token2}` },
      });
      const localBoard = (await localBoardRes.json()) as {
        items: Array<{ task: { id: string } }>;
      };
      expect(localBoard.items.some((bItem) => bItem.task.id === bobTask.id)).toBe(false);

      const forbiddenEvents = await fetch(`${url}/api/sessions/${bobSes.id}/events`, {
        headers: { authorization: `Bearer ${token2}` },
      });
      expect(forbiddenEvents.status).toBe(403);

      // Session favorite/rename/delete (owner-scoped)
      const patchRes = await fetch(`${url}/api/sessions/${sessionId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token2}`, "content-type": "application/json" },
        body: JSON.stringify({ title: "Pinned Debug Chat", pinned: true }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as { session: { title: string; pinned: boolean } };
      expect(patched.session.title).toBe("Pinned Debug Chat");
      expect(patched.session.pinned).toBe(true);

      const forbiddenDelete = await fetch(`${url}/api/sessions/${bobSes.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token2}` },
      });
      expect(forbiddenDelete.status).toBe(403);

      const delRes = await fetch(`${url}/api/sessions/${sessionId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token2}` },
      });
      expect(delRes.status).toBe(200);

      a.s.send(
        JSON.stringify({ type: "session.subscribe", requestId: "sub_bob", sessionId: bobSes.id }),
      );
      const subAck = await waitOn(
        a.s,
        a.msgs,
        (m) => m.type === "rpc.ack" && m.requestId === "sub_bob",
      );
      expect(subAck.ok).toBe(false);
      expect(subAck.code).toBe("POLICY_DENIED");

      unsub.s.close();
      a.s.close();
      b.s.close();

      // 7. K-9: Outbox notifications deliver offline (readable on reconnect + read_at persists) and live over WS
      const bgSes = kernel.createSession({ userId: "local", kind: "internal" });
      const bgTask = kernel.submitTask({
        sessionId: bgSes.id,
        title: "Offline notify task",
        goal: "Run offline",
        deliveryMode: "notify",
      });
      await kernel.waitForIdle();
      await kernel.outbox.flush();

      const notifRes = await fetch(`${url}/api/notifications`, {
        headers: { authorization: `Bearer ${token2}` },
      });
      expect(notifRes.status).toBe(200);
      const { items: notifs } = (await notifRes.json()) as {
        items: Array<{ id: string; taskId: string; status: string; readAt: string | null }>;
      };
      const bgNotif = notifs.find((n) => n.taskId === bgTask.id);
      expect(bgNotif).toBeDefined();
      expect(bgNotif?.status).toBe("sent");
      expect(bgNotif?.readAt).toBeNull();

      const readRes = await fetch(`${url}/api/notifications/${bgNotif!.id}/read`, {
        method: "POST",
        headers: { authorization: `Bearer ${token2}` },
      });
      expect(readRes.status).toBe(200);
      const readData = (await readRes.json()) as { item: { readAt: string | null } };
      expect(readData.item.readAt).toBeTruthy();

      const unreadRes = await fetch(`${url}/api/notifications?unreadOnly=true`, {
        headers: { authorization: `Bearer ${token2}` },
      });
      const { items: unread } = (await unreadRes.json()) as { items: Array<{ id: string }> };
      expect(unread.some((n) => n.id === bgNotif!.id)).toBe(false);

      // Live WS push when client is connected
      const liveWs = await openWs();
      const liveTask = kernel.submitTask({
        sessionId: bgSes.id,
        title: "Live notify task",
        goal: "Run live",
        deliveryMode: "notify",
      });
      await kernel.waitForIdle();
      await kernel.outbox.flush();
      const pushed = await waitOn(
        liveWs.s,
        liveWs.msgs,
        (m) =>
          m.type === "notification" &&
          (m.notification as { taskId?: string })?.taskId === liveTask.id,
      );
      expect((pushed.notification as { taskId: string }).taskId).toBe(liveTask.id);
      liveWs.s.close();

      // 8. I-1: MCP Inspector /api/mcp/invoke routes through ToolInvoker (Layer 1 deny + real manualRequestId)
      const gwWithMcp = new RuntimeGateway({
        kernel,
        workspace,
        auth,
        mcpHub: {
          getServerHealth: () => [],
          discoverServer: async () => ({}),
          invokeDirect: async (_toolName, _args, execCtx) => ({ seenTaskId: execCtx.taskId }),
        },
      });
      const mcpSrv = await gwWithMcp.start(0);
      try {
        kernel.security.addRule({
          toolPattern: /^blocked_mcp_tool$/,
          action: "deny",
          reason: "Blocked by Layer 1 policy",
        });
        const deniedInspect = await fetch(`${mcpSrv.url}/api/mcp/invoke`, {
          method: "POST",
          headers: { authorization: `Bearer ${token2}`, "content-type": "application/json" },
          body: JSON.stringify({ toolName: "blocked_mcp_tool", args: {} }),
        });
        expect(deniedInspect.status).toBe(403);

        const okInspect = await fetch(`${mcpSrv.url}/api/mcp/invoke`, {
          method: "POST",
          headers: { authorization: `Bearer ${token2}`, "content-type": "application/json" },
          body: JSON.stringify({ toolName: "allowed_mcp_tool", args: {} }),
        });
        expect(okInspect.status).toBe(200);
        const inspectBody = (await okInspect.json()) as {
          ok: boolean;
          manualRequestId: string;
          result: { seenTaskId: string };
        };
        expect(inspectBody.ok).toBe(true);
        expect(inspectBody.manualRequestId).toMatch(/^req_/);
        expect(inspectBody.result.seenTaskId).toBe(inspectBody.manualRequestId);
        expect(inspectBody.result.seenTaskId).not.toBe("inspector");
      } finally {
        await gwWithMcp.close();
      }
    } finally {
      await gw.close();
      await kernel.shutdown();
      workspace.stop();
    }
  });
});
