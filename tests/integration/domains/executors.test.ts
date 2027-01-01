import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { startTestRuntime } from "@nango/testkit/runtime";
import { describe, expect, it, onTestFinished } from "vitest";

async function startFakeExternalAgentsServer() {
  let a2aCallCount = 0;

  const readBody = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "/";
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    // A2A agent card discovery
    if (req.method === "GET" && url === "/a2a/agents/helper/.well-known/agent-card.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: "Fake A2A Helper",
          version: "1.0.0",
          url: `${base}/a2a/agents/helper/rpc`,
          capabilities: { streaming: true },
          skills: [{ id: "help", name: "Help", description: "Assist user" }],
        }),
      );
      return;
    }

    // A2A JSON-RPC streaming: 1st call returns input_required; 2nd call (resume) completes.
    if (req.method === "POST" && url === "/a2a/agents/helper/rpc") {
      const raw = await readBody(req);
      const body = JSON.parse(raw || "{}") as { method?: string };
      if (body.method === "tasks/cancel") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", result: {} }));
        return;
      }
      a2aCallCount += 1;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      if (a2aCallCount === 1) {
        const evt = {
          jsonrpc: "2.0",
          result: {
            kind: "task",
            id: "remote_a2a_1",
            status: {
              state: "TASK_STATE_INPUT_REQUIRED",
              message: { parts: [{ kind: "text", text: "Please confirm target env" }] },
            },
          },
        };
        res.write(`data: ${JSON.stringify(evt)}\n\n`);
      } else {
        const evt = {
          jsonrpc: "2.0",
          result: {
            kind: "task",
            id: "remote_a2a_1",
            status: {
              state: "TASK_STATE_COMPLETED",
              message: { parts: [{ kind: "text", text: "A2A resumed and deployed to staging" }] },
            },
          },
        };
        res.write(`data: ${JSON.stringify(evt)}\n\n`);
      }
      res.end();
      return;
    }

    // AG-UI streaming endpoint
    if (req.method === "POST" && url === "/agui/agents/streamer") {
      await readBody(req);
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write(
        `data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", delta: "Hello from " })}\n\n`,
      );
      res.write(`data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", delta: "AG-UI!" })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "RUN_FINISHED" })}\n\n`);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  onTestFinished(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return { baseUrl: `http://127.0.0.1:${port}` };
}

describe("L2 Domain: External agent executors (A2A & AG-UI over HTTP)", () => {
  it("discovers and runs A2A (with HITL input_required resume) and AG-UI agents through RuntimeGateway", async () => {
    const extServer = await startFakeExternalAgentsServer();
    const rt = await startTestRuntime();
    const admin = await rt.admin();

    // Register A2A and AG-UI endpoints via workspace REST API.
    expect(
      (
        await admin.put("/api/workspace/external-endpoints/fake-a2a", {
          name: "Fake A2A",
          kind: "a2a",
          urlTemplate: `${extServer.baseUrl}/a2a/agents/{agentId}`,
          agentIds: ["helper"],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await admin.put("/api/workspace/external-endpoints/fake-agui", {
          name: "Fake AG-UI",
          kind: "agui",
          urlTemplate: `${extServer.baseUrl}/agui/agents/{agentId}`,
          agentIds: ["streamer"],
        })
      ).status,
    ).toBe(200);

    const disc = await admin.post<{
      agents: Array<{ key: string; executorKind: string }>;
      health: Array<{ endpointId: string; status: string }>;
    }>("/api/external-agents/discover", {});
    expect(disc.status).toBe(200);
    expect(disc.body.agents.some((a) => a.key === "ext:fake-a2a:helper")).toBe(true);
    expect(disc.body.agents.some((a) => a.key === "ext:fake-agui:streamer")).toBe(true);

    const ws = await admin.ws();

    // 1. Run AG-UI agent over WS and verify streamed output completes.
    const { session: aguiSes } = await ws.rpc<{ session: { id: string } }>({
      type: "session.create",
      activeAgentId: "ext:fake-agui:streamer",
    });
    await ws.rpc({ type: "session.subscribe", sessionId: aguiSes.id });
    const aguiRun = await ws.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: aguiSes.id,
      goal: "Say hi via AG-UI",
    });
    await ws.waitForEvent("run.finished", (ev) => ev.taskId === aguiRun.task.id);
    expect(rt.runtime.kernel.store.getTaskOrThrow(aguiRun.task.id).outcomeSummary).toContain(
      "Hello from AG-UI!",
    );

    // 2. Run A2A agent: suspends on input_required -> user resolves interaction -> completes.
    const { session: a2aSes } = await ws.rpc<{ session: { id: string } }>({
      type: "session.create",
      activeAgentId: "ext:fake-a2a:helper",
    });
    await ws.rpc({ type: "session.subscribe", sessionId: a2aSes.id });
    const a2aRun = await ws.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: a2aSes.id,
      goal: "Deploy release",
    });
    const intEvt = await ws.waitForEvent(
      "interaction.requested",
      (ev) => ev.taskId === a2aRun.task.id,
    );
    const interactionId = (intEvt.payload as { interactionId: string }).interactionId;
    expect(rt.runtime.kernel.store.getTaskOrThrow(a2aRun.task.id).status).toBe(
      "waiting_interaction",
    );

    await ws.rpc({
      type: "interaction.resolve",
      interactionId,
      decision: { approved: true, text: "staging", answer: "staging" },
    });
    await ws.waitForEvent("run.finished", (ev) => ev.taskId === a2aRun.task.id);
    expect(rt.runtime.kernel.store.getTaskOrThrow(a2aRun.task.id).outcomeSummary).toContain(
      "A2A resumed and deployed to staging",
    );
    await ws.close();
  });
});
