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
  TurnQueue,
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
    const turns = new TurnQueue();
    const workspace = new WorkspaceManager(spaceDir);
    const auth = new LocalAuthManager(dataDir);

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        turns,
        resolveModel: () => makeTextModel("HELLO_FROM_GATEWAY"),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const gw = new RuntimeGateway({ kernel, turns, workspace, auth });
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

      // Correct password succeeds & returns Bearer token
      const loginRes = await fetch(`${url}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "my-secret-pass" }),
      });
      expect(loginRes.status).toBe(200);
      const { token } = (await loginRes.json()) as { token: string };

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

      // 5. Logout revokes token
      const logoutRes = await fetch(`${url}/api/auth/logout`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(logoutRes.status).toBe(200);
      expect(
        (await fetch(`${url}/api/workspace`, { headers: { authorization: `Bearer ${token}` } }))
          .status,
      ).toBe(401);
    } finally {
      await gw.close();
      await kernel.shutdown();
      workspace.stop();
    }
  });
});
