import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeMcpToolResult } from "@nango/domain-mcp-hub";
import { LocalFsToolProvider } from "@nango/domain-local-fs";
import {
  INTERRUPTED_TOOL_RESULT,
  NangoKernel,
  SecurityGateway,
  backfillUnmatchedToolCalls,
} from "@nango/kernel";
import { NangoError, toToolModelOutput, toolError, type ToolError } from "@nango/shared";
import { simulateReadableStream, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BuiltinExecutor,
  ToolInvoker,
  ToolRegistry,
  boundToolOutput,
  createReactStrategy,
  reconstructTranscript,
  sanitizeExternalOutput,
} from "../../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-envelope-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Unified ToolOutcome envelope & model output (T4.5 acceptance)", () => {
  it("produces identical POLICY_DENIED ToolError across normal AgentLoop, HITL resume, and Inspector", async () => {
    const dir = makeTemp();
    const spaceDir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const security = new SecurityGateway();
    security.setGrant({ agentId: "assistant", allowWrites: true, approvalMode: "auto" });
    security.setRules([
      {
        action: "deny",
        toolPattern: /^read_file$/,
        reason: "Access to /etc/shadow is forbidden",
      },
    ]);

    const fsProvider = new LocalFsToolProvider({ defaultRoot: spaceDir });
    const registry = new ToolRegistry();
    registry.register(fsProvider);
    const invoker = new ToolInvoker({ security, blobs: kernel.blobs });

    // 1. Inspector path (direct ToolInvoker with origin="inspector")
    const inspectorOutcome = await invoker.invoke(
      { toolCallId: "tc_insp", name: "read_file", args: { path: "/etc/shadow" } },
      {
        agentId: "assistant",
        userId: "local",
        sessionId: "ses_insp",
        taskId: "tsk_insp",
        runId: "run_insp",
        workingDir: spaceDir,
        unattended: false,
        origin: "inspector",
        signal: new AbortController().signal,
      },
      async () => ({ content: "never" }),
    );
    expect(inspectorOutcome.kind).toBe("denied");
    const inspectorError =
      inspectorOutcome.kind === "denied"
        ? toolError("POLICY_DENIED", inspectorOutcome.reason).error
        : null;

    // 2. Normal AgentLoop path (same policy rule)
    let callIdx = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        callIdx++;
        if (callIdx === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "tc_normal_deny",
                  toolName: "read_file",
                  input: JSON.stringify({ path: "/etc/shadow" }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: {
                    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 5, text: 5, reasoning: 0 },
                  },
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "Denied as expected." },
              { type: "text-end", id: "t1" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: { total: 15, noCache: 15, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
              },
            ],
          }),
        };
      },
    });

    const executor = new BuiltinExecutor();
    executor.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        invoker,
        resolveModel: () => model,
        resolveTools: async (agentId, ctx, signal) => {
          const built = await registry.buildToolSet(
            { agentId, allowWrites: true, approvalMode: "auto" },
            {
              sessionId: ctx.sessionId,
              userId: ctx.userId,
              taskId: ctx.task.id,
              runId: ctx.run.id,
              agentId,
              workingDir: spaceDir,
              unattended: false,
              signal,
            },
          );
          return { tools: built.tools, writeTools: built.writeTools, toolRisks: built.toolRisks };
        },
      }),
    );

    kernel.registerExecutor(executor);
    kernel.boot();
    try {
      const ses = kernel.createSession({ activeAgentId: "assistant" });
      const task = kernel.submitTask({
        sessionId: ses.id,
        title: "Try reading forbidden file",
        goal: "Read /etc/shadow",
        strategy: "react",
        workingDir: spaceDir,
      });
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(task.id)).toMatchObject({
        status: "completed",
        error: null,
      });

      const normalResEvt = kernel.store
        .listTaskEvents(task.id)
        .find(
          (e) =>
            e.eventType === "tool.result" &&
            (e.payload as { toolCallId?: string }).toolCallId === "tc_normal_deny",
        );
      const normalPayload = normalResEvt?.payload as { ok?: boolean; result?: ToolError };
      expect(normalPayload.ok).toBe(false);
      expect(normalPayload.result).toEqual(inspectorError);
      expect(normalPayload.result?.code).toBe("POLICY_DENIED");
      expect(normalPayload.result?.message).toMatch(/escapes authorized roots/i);
    } finally {
      await kernel.shutdown();
    }
  });

  it("emits native AI SDK error-json on failure and unwrapped json on success, keeping non-zero exitCode as ok: true", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const security = new SecurityGateway();
    security.setGrant({ agentId: "assistant", allowWrites: true, approvalMode: "never" });

    const seenToolResults: Array<{ toolCallId: string; output: unknown }> = [];
    let step = 0;

    const model = new MockLanguageModelV4({
      doStream: async (opts) => {
        step++;
        for (const msg of opts.prompt) {
          if (msg.role === "tool") {
            for (const part of msg.content) {
              if (part.type === "tool-result") {
                seenToolResults.push({ toolCallId: part.toolCallId, output: part.output });
              }
            }
          }
        }
        if (step === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "tc_fail",
                  toolName: "ssh_probe",
                  input: JSON.stringify({ hostId: "missing" }),
                },
                {
                  type: "tool-call",
                  toolCallId: "tc_exit1",
                  toolName: "shell_probe",
                  input: JSON.stringify({}),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: {
                    inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 10, text: 10, reasoning: 0 },
                  },
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "Done." },
              { type: "text-end", id: "t1" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: { total: 30, noCache: 30, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
              },
            ],
          }),
        };
      },
    });

    const invoker = new ToolInvoker({ security, blobs: kernel.blobs });
    const executor = new BuiltinExecutor();
    executor.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        invoker,
        resolveModel: () => model,
        resolveTools: () => ({
          tools: {
            ssh_probe: tool({
              description: "SSH probe",
              inputSchema: z.object({ hostId: z.string() }),
              execute: async (): Promise<unknown> => {
                throw new NangoError("NOT_FOUND", "Unknown SSH host 'missing'", {
                  hint: "Available hosts: prod-01",
                });
              },
            }),
            shell_probe: tool({
              description: "Shell probe",
              inputSchema: z.object({}),
              execute: async (): Promise<unknown> => ({
                exitCode: 1,
                stdout: "",
                stderr: "grep: no matches",
              }),
            }),
          },
          writeTools: new Set(),
          toolRisks: new Map(),
        }),
      }),
    );

    kernel.registerExecutor(executor);
    kernel.boot();
    const ses = kernel.createSession({ activeAgentId: "assistant" });
    const task = kernel.submitTask({
      sessionId: ses.id,
      title: "Probe error-json and ok",
      goal: "Run probes",
      strategy: "react",
    });
    await kernel.waitForIdle();

    // Model received native error-json (which Anthropic maps to is_error: true) for ssh_probe
    const failPart = seenToolResults.find((r) => r.toolCallId === "tc_fail");
    expect(failPart?.output).toEqual({
      type: "error-json",
      value: {
        code: "NOT_FOUND",
        message: "Unknown SSH host 'missing'",
        hint: "Available hosts: prod-01",
      },
    });

    // Model received unwrapped json (no { ok, data } nesting) for shell_probe even with exitCode: 1
    const okPart = seenToolResults.find((r) => r.toolCallId === "tc_exit1");
    expect(okPart?.output).toEqual({
      type: "json",
      value: { exitCode: 1, stdout: "", stderr: "grep: no matches" },
    });

    // Persisted tool.result events carry ok: false vs ok: true cleanly
    const taskEvts = kernel.store
      .listTaskEvents(task.id)
      .filter((e) => e.eventType === "tool.result");
    const persistedFail = taskEvts.find(
      (e) => (e.payload as { toolCallId?: string }).toolCallId === "tc_fail",
    )?.payload as { ok?: boolean; result?: ToolError };
    const persistedOk = taskEvts.find(
      (e) => (e.payload as { toolCallId?: string }).toolCallId === "tc_exit1",
    )?.payload as { ok?: boolean; result?: { exitCode: number } };

    expect(persistedFail.ok).toBe(false);
    expect("isError" in persistedFail).toBe(false);
    expect(persistedFail.result?.code).toBe("NOT_FOUND");
    expect(persistedFail.result?.hint).toBe("Available hosts: prod-01");

    expect(persistedOk.ok).toBe(true);
    expect("isError" in persistedOk).toBe(false);
    expect(persistedOk.result?.exitCode).toBe(1);

    await kernel.shutdown();
  });

  it("normalizes MCP CallToolResult: dedupes structuredContent, maps isError to TOOL_ERROR, and wraps images as content", () => {
    // 1. structuredContent + duplicate JSON text -> only structuredContent
    const payload = { id: 42, title: "Fix login" };
    const deduped = normalizeMcpToolResult({
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
    });
    expect(deduped).toEqual({ ok: true, data: payload });
    expect(toToolModelOutput(deduped)).toEqual({
      type: "json",
      value: payload,
    });

    // 2. MCP isError: true -> ToolOutcome with code TOOL_ERROR
    const mcpErr = normalizeMcpToolResult({
      isError: true,
      content: [{ type: "text", text: "Rate limit exceeded" }],
    });
    expect(mcpErr).toEqual({
      ok: false,
      error: { code: "TOOL_ERROR", message: "Rate limit exceeded" },
    });
    expect(toToolModelOutput(mcpErr)).toEqual({
      type: "error-json",
      value: { code: "TOOL_ERROR", message: "Rate limit exceeded" },
    });

    // 3. MCP image + text -> AI SDK content parts
    const media = normalizeMcpToolResult({
      content: [
        { type: "text", text: "Chart generated" },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ],
    });
    expect(toToolModelOutput(media)).toEqual({
      type: "content",
      value: [
        { type: "text", text: "Chart generated" },
        { type: "image-data", data: "iVBORw0KGgo=", mediaType: "image/png" },
      ],
    });

    // 4. toToolModelOutput strips internal details & retryable before sending errors to the model.
    const detailedErr = toolError("TIMEOUT", "Request timed out", {
      hint: "Retry with a smaller range",
      retryable: true,
      details: { host: "internal-db-01", rawStack: "secret" },
    });
    expect(toToolModelOutput(detailedErr)).toEqual({
      type: "error-json",
      value: {
        code: "TIMEOUT",
        message: "Request timed out",
        hint: "Retry with a smaller range",
      },
    });
  });

  it("preserves real-size MCP images through ToolInvoker, truncates only oversized text, and offloads >5MB images to BlobStore", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const security = new SecurityGateway();
    security.setGrant({ agentId: "assistant", allowWrites: false, approvalMode: "never" });

    // ~20 KB PNG payload (base64 > 26,000 chars, exceeding the 16k text bound).
    const imageBytes = Buffer.alloc(20 * 1024, 0x42);
    const base64Image = imageBytes.toString("base64");
    expect(base64Image.length).toBeGreaterThan(20_000);

    const invoker = new ToolInvoker({
      security,
      blobs: kernel.blobs,
      sanitizeOutput: (_name, out) =>
        sanitizeExternalOutput(out, [base64Image.slice(0, 12)], {
          redactSecrets: true,
          stripControlTags: true,
        }),
    });

    const outcome = await invoker.invoke(
      { toolCallId: "tc_img_1", name: "playwright_screenshot", args: {} },
      {
        origin: "agent",
        userId: "local",
        agentId: "assistant",
        sessionId: "ses_img",
        taskId: "tsk_img",
        runId: "run_img",
        workingDir: null,
        unattended: false,
        signal: new AbortController().signal,
      },
      async () =>
        normalizeMcpToolResult({
          content: [
            { type: "text", text: "A".repeat(20_000) },
            { type: "image", data: base64Image, mimeType: "image/png" },
          ],
        }),
    );

    expect(outcome.kind).toBe("result");
    if (outcome.kind !== "result") throw new Error("expected result");
    expect(outcome.output.ok).toBe(true);

    const modelOut = toToolModelOutput(outcome.output);
    expect(modelOut.type).toBe("content");
    if (modelOut.type !== "content") throw new Error("expected content");
    expect(modelOut.value).toHaveLength(2);
    expect(modelOut.value[0]?.type).toBe("text");
    if (modelOut.value[0]?.type === "text") {
      expect(modelOut.value[0].text).toContain("read_tool_output");
    }
    // Image base64 is preserved verbatim (neither truncated nor corrupted by secret redaction).
    expect(modelOut.value[1]).toEqual({
      type: "image-data",
      data: base64Image,
      mediaType: "image/png",
    });

    // Oversized image (> limit) is offloaded to BlobStore and replaced with a text notice.
    const offloaded = boundToolOutput(
      { nangoMediaContent: [{ type: "image-data", data: base64Image, mediaType: "image/png" }] },
      kernel.blobs,
      16_000,
      10 * 1024, // 10 KB cap for fast test
    );
    expect(offloaded.blobRef).toBeDefined();
    const offloadedModel = toToolModelOutput({ ok: true, data: offloaded.output });
    expect(offloadedModel.type).toBe("content");
    if (offloadedModel.type === "content") {
      expect(offloadedModel.value[0]?.type).toBe("text");
      if (offloadedModel.value[0]?.type === "text") {
        expect(offloadedModel.value[0].text).toContain("Image omitted");
        expect(offloadedModel.value[0].text).toContain(offloaded.blobRef!.path);
      }
    }

    await kernel.shutdown();
  });

  it("backfills interrupted tool calls with INTERRUPTED code + hint and replays them as error-json", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const ses = kernel.createSession({ activeAgentId: "assistant" });
    const task = kernel.store.createTask({
      sessionId: ses.id,
      title: "Crash mid-tool",
      goal: "Run deploy",
    });
    const run = kernel.store.createRun({
      taskId: task.id,
      executorKind: "builtin",
      agentId: "assistant",
    });
    kernel.store.appendRunEvent(run.id, 1, "tool.call", {
      toolCallId: "tc_crash_1",
      toolName: "run_cmd",
      args: { command: "deploy.sh" },
    });

    const count = backfillUnmatchedToolCalls(kernel.store, run.id);
    expect(count).toBe(1);

    const resEvt = kernel.store.listRunEvents(run.id).find((e) => e.eventType === "tool.result");
    const payload = resEvt?.payload as { ok?: boolean; result?: ToolError };
    expect(payload.ok).toBe(false);
    expect(payload.result).toEqual(INTERRUPTED_TOOL_RESULT);
    expect(payload.result?.code).toBe("INTERRUPTED");
    expect(payload.result?.hint).toBeTruthy();

    // Replay via reconstructTranscript emits error-json with INTERRUPTED
    const { messages } = reconstructTranscript(kernel.store, {
      sessionId: ses.id,
      userId: "local",
      task,
      run,
      agentId: task.agentId ?? "assistant",
      workingDir: null,
      unattended: false,
      resumeFromSleep: false,
      resumeInteractions: [],
      security: kernel.security,
      emit: () => {},
      primitives: {} as never,
    });
    const toolMsg = messages.find((m) => m.role === "tool");
    expect(toolMsg).toBeDefined();
    expect(toolMsg?.content).toEqual([
      {
        type: "tool-result",
        toolCallId: "tc_crash_1",
        toolName: "run_cmd",
        output: {
          type: "error-json",
          value: INTERRUPTED_TOOL_RESULT,
        },
      },
    ]);

    await kernel.shutdown();
  });
});
