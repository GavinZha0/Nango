import type { ExternalEndpointConfig, RunContext } from "@nango/shared";
import { describe, expect, it, vi } from "vitest";
import {
  ExternalAgentHub,
  assertSafeOutboundUrl,
  parseSseStream,
  resolveTemplateUrl,
} from "../src/index.js";

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function makeRunCtx(agentId: string, goal: string): RunContext {
  return {
    sessionId: "ses_1",
    userId: "local",
    task: {
      id: "tsk_1",
      sessionId: "ses_1",
      parentTaskId: null,
      agentId,
      executorKind: null,
      title: goal,
      goal,
      input: null,
      strategy: "react",
      plan: null,
      joinGroupId: null,
      deliveryMode: "notify",
      waitFor: null,
      workingDir: null,
      unattended: false,
      status: "running",
      outcomeSummary: null,
      error: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
    },
    run: {
      id: "run_1",
      taskId: "tsk_1",
      executorKind: "a2a",
      agentId,
      attemptNo: 1,
      stepCursor: 0,
      usage: null,
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
    },
    agentId,
    workingDir: null,
    unattended: false,
    resumeInteractions: [],
    primitives: {
      spawn: vi.fn(),
      spawnBatch: vi.fn(),
      join: vi.fn(),
      send: vi.fn(),
      handoff: vi.fn(),
      waitFor: vi.fn(),
      updatePlan: vi.fn(),
      ask: vi.fn().mockResolvedValue({ interactionId: "int_1" }),
    },
    security: { evaluateToolCall: () => ({ action: "allow" }) },
    emit: vi.fn(),
    setExternalRef: vi.fn(),
  };
}

describe("packages/domains/executors", () => {
  it("resolves templates and enforces SSRF boundaries", () => {
    expect(resolveTemplateUrl("http://127.0.0.1:7777/a2a/agents/{agentId}/", "test_agent")).toBe(
      "http://127.0.0.1:7777/a2a/agents/test_agent",
    );
    expect(() => assertSafeOutboundUrl("http://169.254.169.254/latest/meta-data", true)).toThrow(
      /metadata/i,
    );
    expect(() => assertSafeOutboundUrl("file:///etc/passwd", true)).toThrow(/protocol/i);
    expect(() => assertSafeOutboundUrl("http://127.0.0.1:7777", false)).toThrow(/private/i);
    expect(assertSafeOutboundUrl("http://127.0.0.1:7777", true).hostname).toBe("127.0.0.1");
  });

  it("parses SSE frames cleanly", async () => {
    const res = sseResponse([
      'event: RunContent\ndata: {"content":"hi"}\n\n',
      'data: {"content":"!"}\n\n',
    ]);
    const frames = [];
    for await (const f of parseSseStream(res.body!)) frames.push(f);
    expect(frames).toHaveLength(2);
    expect(frames[0]?.event).toBe("RunContent");
    expect(frames[1]?.data).toBe('{"content":"!"}');
  });

  it("discovers and executes A2A, AG-UI, and Agno REST agents", async () => {
    const endpoints: ExternalEndpointConfig[] = [
      {
        id: "local-a2a",
        kind: "a2a",
        enabled: true,
        urlTemplate: "http://127.0.0.1:7777/a2a/agents/{agentId}",
        agentIds: ["test_agent"],
        syncTimeoutSec: 30,
        allowPrivateNetwork: true,
        sendFullHistory: true,
      },
      {
        id: "local-agui",
        kind: "agui",
        enabled: true,
        urlTemplate: "http://127.0.0.1:7777/agents/{agentId}/agui",
        agentIds: ["test_agent"],
        syncTimeoutSec: 30,
        allowPrivateNetwork: true,
        sendFullHistory: true,
      },
      {
        id: "local-agno",
        kind: "rest",
        preset: "agno",
        enabled: true,
        urlTemplate: "http://127.0.0.1:7777",
        agentIds: [],
        syncTimeoutSec: 30,
        allowPrivateNetwork: true,
        sendFullHistory: true,
      },
    ];

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/.well-known/agent-card.json")) {
        return Response.json({
          name: "A2A Test Agent",
          version: "1.0.0",
          url: "http://127.0.0.1:7777/a2a/agents/test_agent/v1/rpc",
          capabilities: { streaming: true },
          skills: [{ id: "s1", name: "Docs", description: "Search docs" }],
        });
      }
      if (url.endsWith("/v1/rpc")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
        if (body.method === "tasks/cancel") return Response.json({ jsonrpc: "2.0", result: {} });
        return sseResponse([
          `data: ${JSON.stringify({ jsonrpc: "2.0", result: { kind: "task", id: "rt_1", status: { state: "TASK_STATE_WORKING", message: { parts: [{ kind: "text", text: "Hello A2A" }] } } } })}\n\n`,
        ]);
      }
      if (url.endsWith("/agents/test_agent/agui")) {
        return sseResponse([
          `data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", delta: "Hello AG-UI" })}\n\n`,
          `data: ${JSON.stringify({ type: "RUN_FINISHED" })}\n\n`,
        ]);
      }
      if (url.endsWith("/agents")) {
        return Response.json([{ id: "test_agent", name: "Agno Agent" }]);
      }
      if (url.endsWith("/agents/test_agent/runs")) {
        return sseResponse([
          `event: RunContent\ndata: ${JSON.stringify({ event: "RunContent", content: "Hello Agno" })}\n\n`,
        ]);
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const hub = new ExternalAgentHub({
      getEndpoints: () => endpoints,
      resolveHeaders: async () => ({}),
      fetchImpl: mockFetch,
    });

    const { agents, health } = await hub.discoverAll();
    expect(health.every((h) => h.status === "connected")).toBe(true);
    expect(agents).toHaveLength(3);
    expect(hub.resolveExecutorKind("ext:local-a2a:test_agent")).toBe("a2a");
    expect(hub.resolveExecutorKind("ext:local-agui:test_agent")).toBe("agui");
    expect(hub.resolveExecutorKind("ext:local-agno:test_agent")).toBe("rest");

    const a2aEvents = [];
    const a2aCtx = makeRunCtx("ext:local-a2a:test_agent", "hi");
    for await (const ev of hub.a2a.start(a2aCtx, new AbortController().signal)) a2aEvents.push(ev);
    expect(a2aEvents.some((e) => e.type === "text.message" && e.payload.text === "Hello A2A")).toBe(
      true,
    );
    expect(a2aCtx.setExternalRef).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "a2a", remoteTaskId: "rt_1" }),
    );

    const aguiEvents = [];
    for await (const ev of hub.agui.start(
      makeRunCtx("ext:local-agui:test_agent", "hi"),
      new AbortController().signal,
    )) {
      aguiEvents.push(ev);
    }
    expect(
      aguiEvents.some((e) => e.type === "text.message" && e.payload.text === "Hello AG-UI"),
    ).toBe(true);

    const restEvents = [];
    for await (const ev of hub.rest.start(
      makeRunCtx("ext:local-agno:test_agent", "hi"),
      new AbortController().signal,
    )) {
      restEvents.push(ev);
    }
    expect(
      restEvents.some((e) => e.type === "text.message" && e.payload.text === "Hello Agno"),
    ).toBe(true);
  });
});
