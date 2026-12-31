import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSafeOutboundUrl } from "@nango/kernel";
import type { ExternalEndpointConfig, RunContext } from "@nango/shared";
import { describe, expect, it, vi } from "vitest";
import {
  ExternalAgentHub,
  buildSafeCliEnv,
  parseSseStream,
  resolveTemplateUrl,
  resolveWindowsCliCommand,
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
      scheduleId: null,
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
    expect(() => assertSafeOutboundUrl("http://169.254.169.254/latest/meta-data")).toThrow(
      /metadata/i,
    );
    expect(() => assertSafeOutboundUrl("file:///etc/passwd")).toThrow(/protocol/i);
    expect(assertSafeOutboundUrl("http://127.0.0.1:7777").hostname).toBe("127.0.0.1");
    expect(assertSafeOutboundUrl("http://192.168.1.50:8000/a2a").hostname).toBe("192.168.1.50");
    expect(assertSafeOutboundUrl("https://fcm.googleapis.com/v1").hostname).toBe(
      "fcm.googleapis.com",
    );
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
        sendFullHistory: true,
      },
      {
        id: "local-agui",
        kind: "agui",
        enabled: true,
        urlTemplate: "http://127.0.0.1:7777/agents/{agentId}/agui",
        agentIds: ["test_agent"],
        syncTimeoutSec: 30,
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
          `data: ${JSON.stringify({ jsonrpc: "2.0", result: { kind: "task", id: "rt_1", status: { state: "TASK_STATE_COMPLETED", message: { parts: [{ kind: "text", text: "Hello A2A" }] } } } })}\n\n`,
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

  it("handles A2A append deltas, authenticated cancel, and Dify session conversation_id", async () => {
    const endpoints: ExternalEndpointConfig[] = [
      {
        id: "auth-a2a",
        kind: "a2a",
        enabled: true,
        urlTemplate: "http://127.0.0.1:7777/a2a/agents/{agentId}",
        agentIds: ["bot"],
        credentialRef: "my-a2a-cred",
        syncTimeoutSec: 30,
        sendFullHistory: true,
      },
      {
        id: "my-dify",
        kind: "rest",
        preset: "dify",
        enabled: true,
        urlTemplate: "http://127.0.0.1:7778/v1/chat-messages",
        agentIds: ["helper"],
        syncTimeoutSec: 30,
        sendFullHistory: true,
      },
    ];

    const cancelHeaders: Record<string, string>[] = [];
    const difyBodies: Array<Record<string, unknown>> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/a2a/agents/bot")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
        if (body.method === "tasks/cancel") {
          cancelHeaders.push((init?.headers ?? {}) as Record<string, string>);
          return Response.json({ jsonrpc: "2.0", result: {} });
        }
        return sseResponse([
          `data: ${JSON.stringify({ jsonrpc: "2.0", result: { kind: "artifact-update", taskId: "rt_9", append: true, artifact: { parts: [{ kind: "text", text: "a" }] } } })}\n\n`,
          `data: ${JSON.stringify({ jsonrpc: "2.0", result: { kind: "artifact-update", taskId: "rt_9", append: true, artifact: { parts: [{ kind: "text", text: "a" }] } } })}\n\n`,
          `data: ${JSON.stringify({ jsonrpc: "2.0", result: { kind: "artifact-update", taskId: "rt_9", append: true, artifact: { parts: [{ kind: "text", text: "!" }] } } })}\n\n`,
        ]);
      }
      if (url.endsWith("/v1/chat-messages")) {
        difyBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return sseResponse([
          `data: ${JSON.stringify({ event: "message", conversation_id: "conv_42", task_id: "dt_1", answer: "ok" })}\n\n`,
        ]);
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    let savedRef: {
      kind: string;
      remoteTaskId: string;
      endpoint: string;
      contextId?: string;
      meta?: Record<string, unknown>;
    } | null = null;
    const hub = new ExternalAgentHub({
      getEndpoints: () => endpoints,
      resolveHeaders: async (ref): Promise<Record<string, string>> =>
        ref ? { Authorization: "Bearer secret-tok" } : {},
      getLastSessionExternalRef: () => savedRef,
      fetchImpl: mockFetch,
    });

    const a2aCtx = makeRunCtx("ext:auth-a2a:bot", "repeat");
    a2aCtx.setExternalRef = (ref) => {
      savedRef = ref;
    };
    const a2aEvents = [];
    for await (const ev of hub.a2a.start(a2aCtx, new AbortController().signal)) a2aEvents.push(ev);
    expect(a2aEvents.some((e) => e.type === "text.message" && e.payload.text === "aa!")).toBe(true);

    await hub.a2a.cancel("run_1", savedRef);
    expect(cancelHeaders[0]?.Authorization).toBe("Bearer secret-tok");

    savedRef = null;
    const difyTurn1 = makeRunCtx("ext:my-dify:helper", "turn 1");
    difyTurn1.setExternalRef = (ref) => {
      savedRef = ref;
    };
    for await (const _ of hub.rest.start(difyTurn1, new AbortController().signal)) {
      // consume
    }
    expect((savedRef as { contextId?: string } | null)?.contextId).toBe("conv_42");

    const difyTurn2 = makeRunCtx("ext:my-dify:helper", "turn 2");
    difyTurn2.task.id = "tsk_2";
    for await (const _ of hub.rest.start(difyTurn2, new AbortController().signal)) {
      // consume
    }
    expect(difyBodies[1]?.conversation_id).toBe("conv_42");
  });

  it("runs CliExecutor generic streaming, Claude JSONL resume, and strips secret env vars", async () => {
    const safeEnv = buildSafeCliEnv({
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-secret",
      CLAUDECODE: "1",
      NANGO_MASTER_KEY: "top-secret",
    });
    expect(safeEnv.PATH).toBe("/usr/bin");
    expect(safeEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(safeEnv.CLAUDECODE).toBeUndefined();
    expect(safeEnv.NANGO_MASTER_KEY).toBeUndefined();

    const claudeMockScript = [
      `const args = process.argv.slice(2);`,
      `const resumed = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;`,
      `console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: resumed ? "resumed:" + resumed : "fresh-reply" } } }));`,
      `console.log(JSON.stringify({ type: "result", session_id: "cls_99", is_error: false, usage: { input_tokens: 12, output_tokens: 8 } }));`,
    ].join(" ");

    const agyMockScript = [
      `const args = process.argv.slice(2);`,
      `const conv = args.includes("--conversation") ? args[args.indexOf("--conversation") + 1] : null;`,
      `console.log(JSON.stringify({ event: "init", conversation_id: "agy_conv_7" }));`,
      `console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "agy_conv_7", step_type: "agent_response", text_delta: conv ? "agy:" + conv : "agy-fresh" } }));`,
      `console.log(JSON.stringify({ event: "result", result: { conversation_id: "agy_conv_7", status: "SUCCESS", response: conv ? "agy:" + conv : "agy-fresh", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } }));`,
    ].join(" ");

    const endpoints: ExternalEndpointConfig[] = [
      {
        id: "local-echo",
        kind: "cli",
        cliPreset: "generic",
        enabled: true,
        command: process.execPath,
        args: ["-e", 'process.stdout.write("echo:" + process.argv[1])', "{{goal}}"],
        agentIds: [],
        syncTimeoutSec: 15,
        sendFullHistory: true,
      },
      {
        id: "local-claude",
        kind: "cli",
        cliPreset: "claude",
        enabled: true,
        command: process.execPath,
        args: ["-e", claudeMockScript, "{{goal}}"],
        agentIds: [],
        syncTimeoutSec: 15,
        sendFullHistory: true,
      },
      {
        id: "local-agy",
        kind: "cli",
        cliPreset: "antigravity",
        enabled: true,
        command: process.execPath,
        args: ["-e", agyMockScript, "{{goal}}"],
        agentIds: [],
        syncTimeoutSec: 15,
        sendFullHistory: true,
      },
    ];

    let savedRef: {
      kind: string;
      remoteTaskId: string;
      endpoint: string;
      contextId?: string;
    } | null = null;
    const hub = new ExternalAgentHub({
      getEndpoints: () => endpoints,
      resolveHeaders: async () => ({}),
      getLastSessionExternalRef: () => savedRef,
      defaultWorkingDir: process.cwd(),
    });

    const { agents } = await hub.discoverAll();
    expect(agents.map((a) => a.key)).toEqual([
      "ext:local-echo:local-echo",
      "ext:local-claude:local-claude",
      "ext:local-agy:local-agy",
    ]);

    const genericEvents = [];
    for await (const ev of hub.cli.start(
      makeRunCtx("ext:local-echo:local-echo", "hello cli"),
      new AbortController().signal,
    )) {
      genericEvents.push(ev);
    }
    expect(
      genericEvents.some((e) => e.type === "text.message" && e.payload.text === "echo:hello cli"),
    ).toBe(true);

    // Turn 1: captures session_id and usage from JSONL stream
    const c1 = makeRunCtx("ext:local-claude:local-claude", "first");
    c1.setExternalRef = (ref) => {
      savedRef = ref;
    };
    const ev1 = [];
    for await (const ev of hub.cli.start(c1, new AbortController().signal)) ev1.push(ev);
    expect(ev1.some((e) => e.type === "text.message" && e.payload.text === "fresh-reply")).toBe(
      true,
    );
    expect((savedRef as { contextId?: string } | null)?.contextId).toBe("cls_99");

    // Turn 2: automatically injects --resume cls_99
    const c2 = makeRunCtx("ext:local-claude:local-claude", "second");
    c2.task.id = "tsk_2";
    const ev2 = [];
    for await (const ev of hub.cli.start(c2, new AbortController().signal)) ev2.push(ev);
    expect(ev2.some((e) => e.type === "text.message" && e.payload.text === "resumed:cls_99")).toBe(
      true,
    );

    // Antigravity CLI (agy): captures conversation_id and injects --conversation on turn 2
    savedRef = null;
    const a1 = makeRunCtx("ext:local-agy:local-agy", "first");
    a1.setExternalRef = (ref) => {
      savedRef = ref;
    };
    const aev1 = [];
    for await (const ev of hub.cli.start(a1, new AbortController().signal)) aev1.push(ev);
    expect(aev1.some((e) => e.type === "text.message" && e.payload.text === "agy-fresh")).toBe(
      true,
    );
    expect((savedRef as { contextId?: string } | null)?.contextId).toBe("agy_conv_7");

    const a2 = makeRunCtx("ext:local-agy:local-agy", "second");
    a2.task.id = "tsk_3";
    const aev2 = [];
    for await (const ev of hub.cli.start(a2, new AbortController().signal)) aev2.push(ev);
    expect(aev2.some((e) => e.type === "text.message" && e.payload.text === "agy:agy_conv_7")).toBe(
      true,
    );
  });

  it("enforces host.shell.enabled, path jail, Windows .cmd unwrapping, parallel tools, and trailing JSONL", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "nango-cli-shim-"));
    try {
      // 1. Windows .cmd shim unwrapping (zero cmd.exe injection)
      const jsEntry = join(tmpDir, "cli-entry.js");
      const cmdShim = join(tmpDir, "fakecli.cmd");
      writeFileSync(jsEntry, 'process.stdout.write("ok")', "utf8");
      writeFileSync(cmdShim, `@echo off\r\n"%~dp0\\node.exe" "%~dp0\\cli-entry.js" %*\r\n`, "utf8");
      const unwrapped = resolveWindowsCliCommand("fakecli", ["-p", "hi & calc"], {
        PATH: tmpDir,
        PATHEXT: ".EXE;.CMD;.BAT",
      });
      expect(unwrapped.command).toBe(process.execPath);
      expect(unwrapped.args).toEqual([jsEntry, "-p", "hi & calc"]);

      // 2. host.shell.enabled gate & SecurityGateway path jail
      const cliEp: ExternalEndpointConfig = {
        id: "gated-cli",
        kind: "cli",
        cliPreset: "claude",
        enabled: true,
        command: process.execPath,
        args: [
          "-e",
          [
            `console.log(JSON.stringify({ type: "assistant", message: { content: [`,
            `  { type: "tool_use", id: "t1", name: "read", input: { p: "a" } },`,
            `  { type: "tool_use", id: "t2", name: "read", input: { p: "b" } }`,
            `] } }));`,
            `process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "no-newline-tail" } } }));`,
          ].join(""),
        ],
        agentIds: [],
        syncTimeoutSec: 15,
        sendFullHistory: true,
      };

      const disabledHub = new ExternalAgentHub({
        getEndpoints: () => [cliEp],
        resolveHeaders: async () => ({}),
        isHostCliEnabled: () => false,
        defaultWorkingDir: tmpDir,
      });
      const collect = async (gen: AsyncIterable<unknown>) => {
        const out = [];
        for await (const e of gen) out.push(e);
        return out;
      };
      await expect(
        collect(
          disabledHub.cli.start(
            makeRunCtx("ext:gated-cli:gated-cli", "go"),
            new AbortController().signal,
          ),
        ),
      ).rejects.toThrow(/host\.shell\.enabled/i);

      const enabledHub = new ExternalAgentHub({
        getEndpoints: () => [cliEp],
        resolveHeaders: async () => ({}),
        isHostCliEnabled: () => true,
        defaultWorkingDir: tmpDir,
      });
      const deniedCtx = makeRunCtx("ext:gated-cli:gated-cli", "go");
      deniedCtx.security = {
        evaluateToolCall: () => ({ action: "deny", reason: "blocked path" }),
      };
      await expect(
        collect(enabledHub.cli.start(deniedCtx, new AbortController().signal)),
      ).rejects.toThrow(/blocked path/i);

      // 3. Parallel tool_use preservation + trailing non-newline JSONL flush
      const events = await collect(
        enabledHub.cli.start(
          makeRunCtx("ext:gated-cli:gated-cli", "go"),
          new AbortController().signal,
        ),
      );
      const toolCalls = events.filter(
        (e): e is { type: "tool.call"; payload: { toolCallId: string } } =>
          (e as { type?: string }).type === "tool.call",
      );
      expect(toolCalls.map((t) => t.payload.toolCallId)).toEqual(["t1", "t2"]);
      expect(
        events.some(
          (e) =>
            (e as { type?: string; payload?: { text?: string } }).type === "text.message" &&
            (e as { payload?: { text?: string } }).payload?.text === "no-newline-tail",
        ),
      ).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
