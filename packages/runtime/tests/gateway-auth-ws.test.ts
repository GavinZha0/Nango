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
  ConfigStore,
  CredentialVault,
  LocalAuthManager,
  MemoryStore,
  RuntimeGateway,
  WorkspaceManager,
  createReactStrategy,
  saveAgentFile,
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
    saveAgentFile(spaceDir, "supervisor", {
      name: "Supervisor",
      role: "supervisor",
      strategy: "react",
      credentialId: "mock",
      model: "mock-model",
      systemPrompt: "Assist user.",
    });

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

      // 2. First-time setup & password login (first account is admin)
      const setupRes = await fetch(`${url}/api/auth/setup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "gavin@example.com",
          displayName: "Gavin",
          password: "my-secret-pass",
        }),
      });
      expect(setupRes.status).toBe(200);
      const setupBody = (await setupRes.json()) as {
        displayName?: string;
        user: { userId: string; role: string };
      };
      expect(setupBody.displayName).toBe("Gavin");
      expect(setupBody.user.role).toBe("admin");
      const adminUserId = setupBody.user.userId;

      // Wrong password fails
      const badLogin = await fetch(`${url}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "gavin@example.com", password: "wrong-password" }),
      });
      expect(badLogin.status).toBe(401);

      // Correct email + password succeeds & returns Bearer token + 7-day persistent HttpOnly cookie
      const loginRes = await fetch(`${url}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "gavin@example.com", password: "my-secret-pass" }),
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
      ).json()) as { displayName?: string; role?: string; userId?: string };
      expect(authStatus.displayName).toBe("Gavin");
      expect(authStatus.role).toBe("admin");
      expect(authStatus.userId).toBe(adminUserId);

      // Authenticated REST succeeds
      const wsInfo = await fetch(`${url}/api/workspace`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(wsInfo.status).toBe(200);

      // 3. Unauthenticated WS and ?token= query param are both rejected (G-2)
      const unauthWsStatus = await new Promise<number>((resolve) => {
        const badWs = new WebSocket(wsUrl);
        badWs.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      });
      expect(unauthWsStatus).toBe(401);

      const queryTokenWsStatus = await new Promise<number>((resolve) => {
        const badWs = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
        badWs.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      });
      expect(queryTokenWsStatus).toBe(401);

      // 4. Authenticated WS via one-time ticket: session.create + run.start + events + client_tool RPC
      const ticketRes = await fetch(`${url}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(ticketRes.status).toBe(200);
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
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
      const { token: token2 } = restartedAuth.login("gavin@example.com", "my-secret-pass");
      const openWs = async () => {
        const s = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${token2}` } });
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
      const bgSes = kernel.createSession({ userId: adminUserId, kind: "internal" });
      const bgTask = kernel.submitTask({
        sessionId: bgSes.id,
        title: "Offline notify task",
        goal: "Run offline",
        deliveryMode: "notify",
        unattended: true,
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
        unattended: true,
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
          invokeDirect: async (_toolName: string, _args: unknown, execCtx: { taskId: string }) => ({
            seenTaskId: execCtx.taskId,
          }),
        } as unknown as NonNullable<ConstructorParameters<typeof RuntimeGateway>[0]["mcpHub"]>,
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

  it("enforces admin/member roles, mandatory temp-password change, per-user isolation, and one-time WS tickets (G-1, G-2)", async () => {
    const root = makeTemp();
    const dataDir = join(root, "data");
    const spaceDir = join(root, "NangoSpace");
    saveAgentFile(spaceDir, "supervisor", {
      name: "Supervisor",
      role: "supervisor",
      strategy: "react",
      credentialId: "mock",
      model: "mock-model",
      systemPrompt: "Assist user.",
    });

    const kernel = new NangoKernel({ dataDir });
    const workspace = new WorkspaceManager(spaceDir);
    const auth = new LocalAuthManager(dataDir);
    const config = new ConfigStore(spaceDir);
    const vault = new CredentialVault(dataDir);
    const memory = new MemoryStore(spaceDir);

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => makeTextModel("OK"),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const gw = new RuntimeGateway({ kernel, workspace, auth, config, vault, memory });
    const { url, wsUrl } = await gw.start(0);

    try {
      // 1. Alice initializes as first admin and pre-creates Bob with a temporary password.
      const aliceSetup = await fetch(`${url}/api/auth/setup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "alice@team.local",
          displayName: "Alice",
          password: "alice-password-1",
        }),
      });
      expect(aliceSetup.status).toBe(200);
      const { token: aliceToken, user: alice } = (await aliceSetup.json()) as {
        token: string;
        user: { userId: string; role: string };
      };
      expect(alice.role).toBe("admin");

      const createBob = await fetch(`${url}/api/auth/users`, {
        method: "POST",
        headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          email: "bob@team.local",
          displayName: "Bob",
          tempPassword: "temp-pass-123",
        }),
      });
      expect(createBob.status).toBe(201);
      const { item: bob } = (await createBob.json()) as {
        item: { userId: string; role: string; mustChangePassword: boolean };
      };
      expect(bob.role).toBe("member");
      expect(bob.mustChangePassword).toBe(true);

      // 2. Bob logs in with temp password -> blocked from /api/* and /ws until password changed.
      const bobTempLogin = await fetch(`${url}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "bob@team.local", password: "temp-pass-123" }),
      });
      expect(bobTempLogin.status).toBe(200);
      const { token: bobTempToken, mustChangePassword } = (await bobTempLogin.json()) as {
        token: string;
        mustChangePassword: boolean;
      };
      expect(mustChangePassword).toBe(true);

      const blockedApi = await fetch(`${url}/api/workspace`, {
        headers: { authorization: `Bearer ${bobTempToken}` },
      });
      expect(blockedApi.status).toBe(403);
      expect(((await blockedApi.json()) as { code: string }).code).toBe("PASSWORD_CHANGE_REQUIRED");

      const blockedWs = await new Promise<number>((resolve) => {
        const s = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${bobTempToken}` } });
        s.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      });
      expect(blockedWs).toBe(403);

      // Bob changes password -> old temp token invalidated, new token works.
      const changeRes = await fetch(`${url}/api/auth/change-password`, {
        method: "POST",
        headers: { authorization: `Bearer ${bobTempToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          currentPassword: "temp-pass-123",
          newPassword: "bob-real-password-2",
        }),
      });
      expect(changeRes.status).toBe(200);
      const { token: bobToken } = (await changeRes.json()) as { token: string };
      expect(
        (
          await fetch(`${url}/api/workspace`, {
            headers: { authorization: `Bearer ${bobTempToken}` },
          })
        ).status,
      ).toBe(401);
      expect(
        (await fetch(`${url}/api/workspace`, { headers: { authorization: `Bearer ${bobToken}` } }))
          .status,
      ).toBe(200);

      // 3. Role boundaries: member cannot manage users, patch config, or mutate/unlock shared credentials.
      expect(
        (await fetch(`${url}/api/auth/users`, { headers: { authorization: `Bearer ${bobToken}` } }))
          .status,
      ).toBe(403);
      expect(
        (
          await fetch(`${url}/api/config`, {
            method: "PATCH",
            headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
            body: JSON.stringify({ "host.shell.enabled": true }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${url}/api/config`, {
            method: "PATCH",
            headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
            body: JSON.stringify({ "host.shell.enabled": false }),
          })
        ).status,
      ).toBe(200);

      // Alice creates shared credential + own personal credential; Bob creates only personal credential.
      const sharedCredRes = await fetch(`${url}/api/credentials`, {
        method: "POST",
        headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: "team-openai",
          serviceType: "llm",
          authType: "api_key",
          provider: "openai",
          payload: { key: "sk-shared-secret-111" },
        }),
      });
      expect(sharedCredRes.status).toBe(201);
      const sharedCredId = ((await sharedCredRes.json()) as { item: { id: string } }).item.id;

      // Bob cannot create, update, or delete shared credentials.
      expect(
        (
          await fetch(`${url}/api/credentials`, {
            method: "POST",
            headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
            body: JSON.stringify({
              name: "bob-shared-attempt",
              serviceType: "llm",
              authType: "api_key",
              provider: "openai",
              payload: { key: "sk-nope-111" },
            }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${url}/api/credentials/${sharedCredId}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${bobToken}` },
          })
        ).status,
      ).toBe(403);

      // Bob CAN create his own personal credential and read masked shared credentials.
      const bobCredRes = await fetch(`${url}/api/credentials`, {
        method: "POST",
        headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          name: "bob-personal-gh",
          serviceType: "mcp",
          authType: "bearer_token",
          provider: "github",
          payload: { token: "ghp-bob-secret-222" },
          metadata: { ownerUserId: bob.userId },
        }),
      });
      expect(bobCredRes.status).toBe(201);
      const bobCredId = ((await bobCredRes.json()) as { item: { id: string } }).item.id;

      const bobCredList = (await (
        await fetch(`${url}/api/credentials`, { headers: { authorization: `Bearer ${bobToken}` } })
      ).json()) as { items: Array<{ id: string }> };
      expect(bobCredList.items.some((i) => i.id === sharedCredId)).toBe(true);
      expect(bobCredList.items.some((i) => i.id === bobCredId)).toBe(true);

      // Unlock uses each user's own password; member unlock excludes shared secrets.
      expect(
        (
          await fetch(`${url}/api/credentials/unlock`, {
            method: "POST",
            headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
            body: JSON.stringify({ password: "alice-password-1" }),
          })
        ).status,
      ).toBe(401);
      const bobUnlock = (await (
        await fetch(`${url}/api/credentials/unlock`, {
          method: "POST",
          headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
          body: JSON.stringify({ password: "bob-real-password-2" }),
        })
      ).json()) as { secrets: Record<string, Record<string, string>> };
      expect(bobUnlock.secrets[bobCredId]?.token).toBe("ghp-bob-secret-222");
      expect(bobUnlock.secrets[sharedCredId]).toBeUndefined();

      const aliceUnlock = (await (
        await fetch(`${url}/api/credentials/unlock`, {
          method: "POST",
          headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
          body: JSON.stringify({ password: "alice-password-1" }),
        })
      ).json()) as { secrets: Record<string, Record<string, string>> };
      expect(aliceUnlock.secrets[sharedCredId]?.key).toBe("sk-shared-secret-111");
      expect(aliceUnlock.secrets[bobCredId]).toBeUndefined();

      // 4. Per-user memory (USER.md) and session/WS notification isolation.
      await fetch(`${url}/api/memory`, {
        method: "PUT",
        headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ target: "user", content: "Alice private note" }),
      });
      await fetch(`${url}/api/memory`, {
        method: "PUT",
        headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
        body: JSON.stringify({ target: "user", content: "Bob private note" }),
      });
      const aliceMem = (await (
        await fetch(`${url}/api/memory`, { headers: { authorization: `Bearer ${aliceToken}` } })
      ).json()) as { user: { content: string } };
      const bobMem = (await (
        await fetch(`${url}/api/memory`, { headers: { authorization: `Bearer ${bobToken}` } })
      ).json()) as { user: { content: string } };
      expect(aliceMem.user.content).toContain("Alice private note");
      expect(aliceMem.user.content).not.toContain("Bob private note");
      expect(bobMem.user.content).toContain("Bob private note");
      expect(bobMem.user.content).not.toContain("Alice private note");

      // 5. G-2: One-time WS ticket works once, then replay is rejected.
      const tRes = await fetch(`${url}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { authorization: `Bearer ${bobToken}` },
      });
      const { ticket } = (await tRes.json()) as { ticket: string };
      const bobWs = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
      await new Promise<void>((res, rej) => {
        bobWs.once("open", () => res());
        bobWs.once("error", rej);
      });
      bobWs.close();

      const replayStatus = await new Promise<number>((resolve) => {
        const s = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
        s.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      });
      expect(replayStatus).toBe(401);

      // 6. Admin role change & self-protection guards.
      const promoteRes = await fetch(`${url}/api/auth/users/${bob.userId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ role: "admin" }),
      });
      expect(promoteRes.status).toBe(200);
      expect(((await promoteRes.json()) as { item: { role: string } }).item.role).toBe("admin");

      const selfRoleRes = await fetch(`${url}/api/auth/users/${alice.userId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ role: "member" }),
      });
      expect(selfRoleRes.status).toBe(400);

      const demoteRes = await fetch(`${url}/api/auth/users/${bob.userId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ role: "member" }),
      });
      expect(demoteRes.status).toBe(200);

      // 7. Admin reset-password auto-generates a tempPassword, invalidates Bob's active token, and blocks self-reset.
      const selfResetRes = await fetch(`${url}/api/auth/users/${alice.userId}/reset-password`, {
        method: "POST",
        headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(selfResetRes.status).toBe(400);

      const resetRes = await fetch(`${url}/api/auth/users/${bob.userId}/reset-password`, {
        method: "POST",
        headers: { authorization: `Bearer ${aliceToken}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(resetRes.status).toBe(200);
      const resetBody = (await resetRes.json()) as {
        item: { mustChangePassword: boolean };
        tempPassword: string;
      };
      expect(resetBody.item.mustChangePassword).toBe(true);
      expect(resetBody.tempPassword.length).toBe(12);
      expect(
        (await fetch(`${url}/api/workspace`, { headers: { authorization: `Bearer ${bobToken}` } }))
          .status,
      ).toBe(401);

      const bobRelogin = await fetch(`${url}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "bob@team.local", password: resetBody.tempPassword }),
      });
      expect(bobRelogin.status).toBe(200);

      // 8. Audit log records auth events and enforces admin-only access on GET /api/audit.
      const badBobLogin = await fetch(`${url}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "bob@team.local", password: "wrong-password" }),
      });
      expect(badBobLogin.status).toBe(401);

      const { token: bobResetToken } = (await bobRelogin.json()) as { token: string };
      expect(
        (await fetch(`${url}/api/audit`, { headers: { authorization: `Bearer ${bobResetToken}` } }))
          .status,
      ).toBe(403);

      const auditRes = await fetch(`${url}/api/audit?category=auth`, {
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      expect(auditRes.status).toBe(200);
      const auditBody = (await auditRes.json()) as {
        items: Array<{ action: string; outcome: string; actorEmail: string | null }>;
        total: number;
      };
      const actions = auditBody.items.map((i) => i.action);
      expect(actions).toContain("setup");
      expect(actions).toContain("login");
      expect(actions).toContain("login_failed");
      expect(actions).toContain("password_change");

      const failedOnlyRes = await fetch(`${url}/api/audit?category=auth&action=login_failed`, {
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      const failedOnly = (await failedOnlyRes.json()) as {
        items: Array<{ action: string; outcome: string }>;
      };
      expect(failedOnly.items.length).toBeGreaterThanOrEqual(1);
      expect(failedOnly.items.every((i) => i.action === "login_failed")).toBe(true);
    } finally {
      await gw.close();
      await kernel.shutdown();
      workspace.stop();
    }
  });

  it("supports reconnect catch-up snapshots/cursors across clients and deduplicates retried run.start submissions (A-1, A-2)", async () => {
    const root = makeTemp();
    const dataDir = join(root, "data");
    const spaceDir = join(root, "NangoSpace");
    saveAgentFile(spaceDir, "supervisor", {
      name: "Supervisor",
      role: "supervisor",
      strategy: "react",
      credentialId: "mock",
      model: "mock-model",
      systemPrompt: "Assist user.",
    });

    const kernel = new NangoKernel({ dataDir });
    const workspace = new WorkspaceManager(spaceDir);
    const auth = new LocalAuthManager(dataDir);
    const { token } = auth.setup({
      email: "client@example.com",
      displayName: "Client User",
      password: "password-123",
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => makeTextModel("OFFLINE_WORK_DONE"),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const gw = new RuntimeGateway({ kernel, workspace, auth });
    const { url, wsUrl } = await gw.start(0);

    const openClient = async () => {
      const s = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${token}` } });
      const msgs: Array<Record<string, unknown>> = [];
      s.on("message", (d) => msgs.push(JSON.parse(d.toString()) as Record<string, unknown>));
      await new Promise<void>((res, rej) => {
        s.once("open", () => res());
        s.once("error", rej);
      });
      const rpcCall = (payload: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const requestId = String(payload.requestId);
          const timer = setTimeout(() => reject(new Error(`WS ack timeout: ${requestId}`)), 5000);
          const check = () => {
            const hit = msgs.find((m) => m.type === "rpc.ack" && m.requestId === requestId);
            if (hit) {
              clearTimeout(timer);
              s.off("message", check);
              resolve(hit);
            }
          };
          s.on("message", check);
          s.send(JSON.stringify(payload));
        });
      return { s, msgs, rpcCall };
    };

    try {
      // 1. Client A creates a session and submits run.start with a stable clientRequestId.
      const clientA = await openClient();
      const sesAck = await clientA.rpcCall({ type: "session.create", requestId: "c_ses" });
      const sessionId = (sesAck.data as { session: { id: string } }).session.id;

      const subBefore = await clientA.rpcCall({
        type: "session.subscribe",
        requestId: "c_sub_0",
        sessionId,
      });
      const cursorBefore = (subBefore.data as { lastEventId: string | null }).lastEventId;
      expect(cursorBefore).toBeNull();

      // A-2: Retried run.start with same clientRequestId returns the exact same task (only 1 created).
      const run1 = await clientA.rpcCall({
        type: "run.start",
        requestId: "r_try_1",
        clientRequestId: "creq_fixed_123",
        sessionId,
        goal: "Run offline work",
      });
      const run2 = await clientA.rpcCall({
        type: "run.start",
        requestId: "r_try_2",
        clientRequestId: "creq_fixed_123",
        sessionId,
        goal: "Run offline work",
      });
      const task1 = (run1.data as { task: { id: string } }).task;
      const task2 = (run2.data as { task: { id: string } }).task;
      expect(task1.id).toBe(task2.id);
      expect(kernel.store.listTasks({ sessionId })).toHaveLength(1);

      // 2. Client A disconnects while work runs to completion.
      clientA.s.close();
      await kernel.waitForIdle();

      // 3. Client B connects elsewhere and subscribes -> receives snapshot + lastEventId cursor.
      const clientB = await openClient();
      const subB = await clientB.rpcCall({
        type: "session.subscribe",
        requestId: "b_sub",
        sessionId,
      });
      const snapB = subB.data as {
        session: { id: string };
        board: Array<{ task: { id: string; status: string } }>;
        pendingInteractions: unknown[];
        lastEventId: string | null;
      };
      expect(snapB.session.id).toBe(sessionId);
      expect(snapB.board).toHaveLength(1);
      expect(snapB.board[0]?.task.status).toBe("completed");
      expect(snapB.lastEventId).toBeTruthy();

      // REST catch-up returns full events and supports incremental ?afterEventId= cursor.
      const allEvtsRes = await fetch(`${url}/api/sessions/${sessionId}/events`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const allEvts = (await allEvtsRes.json()) as {
        events: Array<{ id: string; eventType: string; payload: { text?: string } }>;
        lastEventId: string;
      };
      expect(
        allEvts.events.filter(
          (e) => e.eventType === "text.message" && e.payload.text === "OFFLINE_WORK_DONE",
        ),
      ).toHaveLength(1);
      expect(allEvts.lastEventId).toBe(snapB.lastEventId);

      // Requesting after lastEventId returns 0 duplicate events; a new turn returns only new events.
      const zeroNewRes = await fetch(
        `${url}/api/sessions/${sessionId}/events?afterEventId=${encodeURIComponent(allEvts.lastEventId)}`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      const zeroNew = (await zeroNewRes.json()) as { events: unknown[] };
      expect(zeroNew.events).toHaveLength(0);

      // Second turn on same session -> catch-up via subscribe(afterEventId) returns only new turn's events.
      await clientB.rpcCall({
        type: "run.start",
        requestId: "r_turn_2",
        clientRequestId: "creq_turn_2",
        sessionId,
        goal: "Second turn",
      });
      await kernel.waitForIdle();
      const subDelta = await clientB.rpcCall({
        type: "session.subscribe",
        requestId: "b_sub_delta",
        sessionId,
        afterEventId: allEvts.lastEventId,
      });
      const deltaData = subDelta.data as { events: Array<{ id: string }>; lastEventId: string };
      expect(deltaData.events.length).toBeGreaterThan(0);
      expect(deltaData.events.some((e) => e.id === allEvts.lastEventId)).toBe(false);
      expect(deltaData.lastEventId).not.toBe(allEvts.lastEventId);

      clientB.s.close();
    } finally {
      await gw.close();
      await kernel.shutdown();
      workspace.stop();
    }
  });
});
