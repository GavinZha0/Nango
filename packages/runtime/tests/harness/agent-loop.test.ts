import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NangoKernel } from "@nango/kernel";
import { simulateReadableStream, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BuiltinExecutor,
  CredentialVault,
  createReactStrategy,
  resolveLanguageModel,
} from "../../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-harden-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function streamChunks(chunks: unknown[]): { stream: ReadableStream<never> } {
  return { stream: simulateReadableStream({ chunks: chunks as never[] }) };
}

const FINISH_STOP = {
  type: "finish" as const,
  finishReason: { unified: "stop" as const, raw: "stop" },
  usage: {
    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  },
};

describe("Kernel & Runtime hardening (multi-turn, multi-approval, follow-up, fast model)", () => {
  it("preserves multi-turn session history, injects handoff summary, and auto-runs durable follow-up queue", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const seenPrompts: string[] = [];
    const seenSystems: string[] = [];

    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const serialized = JSON.stringify(prompt);
        seenPrompts.push(serialized);
        const sys = prompt.find((m) => m.role === "system");
        seenSystems.push(typeof sys?.content === "string" ? sys.content : "");
        const reply = serialized.includes("What is my name")
          ? "Your name is Alice."
          : serialized.includes("Follow-up turn")
            ? "FOLLOWUP_DONE"
            : "Nice to meet you, Alice!";
        return streamChunks([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: reply },
          { type: "text-end", id: "t1" },
          FINISH_STOP,
        ]);
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession();
    kernel.store.updateSession(ses.id, { handoffSummary: "Handed off from planner" });

    // Kernel emits followup.ready on session.idle; runtime resolves target/strategy, submits, then consumes.
    kernel.on(
      "followup.ready",
      (f: { sessionId: string; userId: string; text: string; consume: () => void }) => {
        kernel.submitTask({
          sessionId: f.sessionId,
          userId: f.userId,
          title: f.text.slice(0, 60),
          goal: f.text,
          strategy: "react",
        });
        f.consume();
      },
    );

    // Enqueue a durable follow-up before Turn 1 finishes -> dispatched via followup.ready on session.idle.
    kernel.enqueueFollowUp(ses.id, "Follow-up turn: confirm ready");
    kernel.submitTask({ sessionId: ses.id, title: "Turn 1", goal: "My name is Alice" });
    await kernel.waitForIdle();

    // Turn 2 (auto-dispatched follow-up) and Turn 3 must see Turn 1 and handoffSummary.
    const t3 = kernel.submitTask({ sessionId: ses.id, title: "Turn 3", goal: "What is my name?" });
    await kernel.waitForIdle();

    expect(seenSystems[0]).toContain("Handed off from planner");
    expect(seenPrompts[1]).toContain("My name is Alice");
    expect(seenPrompts[2]).toContain("FOLLOWUP_DONE");
    expect(kernel.store.getTaskOrThrow(t3.id).outcomeSummary).toBe("Your name is Alice.");

    await kernel.shutdown();
  });

  it("routes queued follow-up to the new activeAgentId after handoff and deduplicates replay (P2-1)", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const executedAgents: string[] = [];

    kernel.registerExecutor({
      kind: "builtin",
      start(ctx) {
        executedAgents.push(ctx.agentId);
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              if (ctx.agentId === "agent-a") {
                // User queues a follow-up while agent-a is running, then agent-a hands off to agent-b.
                kernel.enqueueFollowUp(ctx.sessionId, "Continue with agent B");
                await ctx.primitives.handoff("agent-b", "Specialist takeover");
              }
              return {
                value: { status: "completed" as const, summary: `done by ${ctx.agentId}` },
                done: true as const,
              };
            },
          }),
        };
      },
      async cancel() {},
    });
    kernel.boot();

    const ses = kernel.createSession({ activeAgentId: "agent-a" });
    const observedPayloads: Array<{
      sessionId: string;
      userId: string;
      agentId: string;
      inboxId: string;
      text: string;
      consume: () => void;
    }> = [];

    const handleFollowUp = (f: (typeof observedPayloads)[number]) => {
      observedPayloads.push(f);
      const latestSession = kernel.store.getSession(f.sessionId);
      kernel.submitTask({
        sessionId: f.sessionId,
        userId: f.userId,
        agentId: latestSession?.activeAgentId ?? f.agentId,
        title: f.text.slice(0, 60),
        goal: f.text,
        strategy: "react",
        clientRequestId: `followup:${f.inboxId}`,
      });
      f.consume();
    };
    kernel.on("followup.ready", handleFollowUp);

    kernel.submitTask({
      sessionId: ses.id,
      agentId: "agent-a",
      title: "Initial turn",
      goal: "Start on agent A",
    });
    await kernel.waitForIdle();

    expect(observedPayloads).toHaveLength(1);
    expect(observedPayloads[0]!.agentId).toBe("agent-b");
    expect(executedAgents).toEqual(["agent-a", "agent-b"]);

    // Invoking the handler a second time for the same inboxId must be idempotent (no duplicate task).
    const beforeCount = kernel.store.listTasks({ sessionId: ses.id }).length;
    handleFollowUp(observedPayloads[0]!);
    await kernel.waitForIdle();
    expect(kernel.store.listTasks({ sessionId: ses.id }).length).toBe(beforeCount);

    await kernel.shutdown();
  });

  it("suspends multiple parallel write tool calls in one step and enforces fail-closed approval", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const executedFiles: string[] = [];

    kernel.security.setGrant({
      agentId: "supervisor",
      allowWrites: false,
      approvalMode: "auto",
    });

    let callNo = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        callNo++;
        if (callNo === 1) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: "tc_1",
              toolName: "write_note",
              input: JSON.stringify({ file: "a.md" }),
            },
            {
              type: "tool-call",
              toolCallId: "tc_2",
              toolName: "write_note",
              input: JSON.stringify({ file: "b.md" }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: FINISH_STOP.usage,
            },
          ]);
        }
        return streamChunks([
          { type: "text-start", id: "t2" },
          { type: "text-delta", id: "t2", delta: "MULTI_APPROVAL_DONE" },
          { type: "text-end", id: "t2" },
          FINISH_STOP,
        ]);
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
        resolveTools: () => ({
          tools: {
            write_note: tool({
              description: "Write a note",
              inputSchema: z.object({ file: z.string() }),
              execute: async ({ file }) => {
                executedFiles.push(file);
                return { written: file };
              },
            }),
          },
          writeTools: new Set(["write_note"]),
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession();
    const task = kernel.submitTask({
      sessionId: ses.id,
      title: "Parallel writes",
      goal: "Write a.md and b.md",
    });
    await kernel.waitForIdle();

    const pending = kernel.store.listInteractions({ taskId: task.id, status: "pending" });
    expect(pending).toHaveLength(2);
    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");

    // Resolve first with malformed empty decision -> must NOT resume yet and must fail-closed (deny).
    kernel.resolveInteraction(pending[0]!.id, {});
    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");

    // Resolve second with explicit approval -> now task resumes, executes ONLY b.md.
    kernel.resolveInteraction(pending[1]!.id, { approved: true });
    await kernel.waitForIdle();

    expect(executedFiles).toEqual(["b.md"]);
    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("completed");
    expect(kernel.store.getTaskOrThrow(task.id).outcomeSummary).toBe("MULTI_APPROVAL_DONE");

    await kernel.shutdown();
  });

  it("requires explicit agent credential + model and falls back to echo when unset", () => {
    const dir = makeTemp();
    const vault = new CredentialVault(join(dir, "data"));

    const cred = vault.create({
      name: "Ollama Local",
      serviceType: "llm",
      authType: "none",
      provider: "ollama",
      payload: {},
    });

    // Missing model throws INVALID_STATE even if credential exists (no silent echo fallback).
    expect(() =>
      resolveLanguageModel({
        agent: {
          id: "a1",
          name: "A1",
          role: "specialist",
          credentialId: cred.name,
          strategy: "react",
          temperature: 0.3,
          maxSteps: 30,
          toolTimeoutSec: 60,
          allowWrites: false,
          approvalMode: "auto",
          mcpServers: [],
          toolGroups: [],
          toolDiscoveryMode: "direct",
          skills: [],
          kbs: [],
          sshHosts: [],
          dataSources: [],
          systemPrompt: "",
          sourcePath: "",
        },
        vault,
      }),
    ).toThrow(/no LLM credential or model/i);

    const real = resolveLanguageModel({
      agent: {
        id: "a1",
        name: "A1",
        role: "specialist",
        credentialId: cred.name,
        model: "qwen2.5:7b",
        strategy: "react",
        temperature: 0.3,
        maxSteps: 30,
        toolTimeoutSec: 60,
        allowWrites: false,
        approvalMode: "auto",
        mcpServers: [],
        toolGroups: [],
        toolDiscoveryMode: "direct",
        skills: [],
        kbs: [],
        sshHosts: [],
        dataSources: [],
        systemPrompt: "",
        sourcePath: "",
      },
      vault,
    });
    expect(typeof real === "object" && "modelId" in real ? real.modelId : "").toBe("qwen2.5:7b");
  });

  it("enforces maxConsecutiveToolErrors circuit-breaker, maxSteps prefix-cache summary, RW barrier, and SecurityGateway guards", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });

    // 1. SecurityGateway hard guard cannot be bypassed even under approvalMode: "never".
    kernel.security.setGrant({ agentId: "supervisor", allowWrites: true, approvalMode: "never" });
    kernel.security.registerGuard({
      id: "sql-readonly",
      stage: "hard",
      checkpoint: "pretool.resource",
      evaluate: (req) =>
        req.toolName === "run_sql" && String((req.args as { sql?: string })?.sql).includes("DROP")
          ? { action: "deny", reason: "DDL blocked by sql-readonly guard" }
          : null,
    });
    expect(
      kernel.security.evaluateToolCall({
        toolName: "run_sql",
        args: { sql: "DROP TABLE orders" },
        agentId: "supervisor",
        unattended: false,
        workingDir: null,
      }),
    ).toEqual({
      action: "deny",
      reason: "DDL blocked by sql-readonly guard",
      checkpoint: "pretool.resource",
      guardId: "sql-readonly",
    });

    // 2. Write barrier serializes concurrent writes & maxConsecutiveToolErrors aborts runaway loops.
    const writeTimeline: string[] = [];
    let failStepCount = 0;
    const model = new MockLanguageModelV4({
      doStream: async ({ toolChoice, tools }) => {
        if (toolChoice?.type === "none") {
          // Verify tools schema is kept intact on maxSteps summary to preserve prompt prefix cache.
          expect(tools && tools.length > 0).toBe(true);
          return streamChunks([
            { type: "text-start", id: "s1" },
            { type: "text-delta", id: "s1", delta: "STEP_LIMIT_SUMMARY_OK" },
            { type: "text-end", id: "s1" },
            FINISH_STOP,
          ]);
        }
        failStepCount++;
        if (failStepCount <= 2) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: `bad_${failStepCount}`,
              toolName: "broken_tool",
              input: JSON.stringify({}),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: FINISH_STOP.usage,
            },
          ]);
        }
        return streamChunks([
          {
            type: "tool-call",
            toolCallId: "w1",
            toolName: "write_item",
            input: JSON.stringify({ id: "A" }),
          },
          {
            type: "tool-call",
            toolCallId: "w2",
            toolName: "write_item",
            input: JSON.stringify({ id: "B" }),
          },
          {
            type: "finish",
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: FINISH_STOP.usage,
          },
        ]);
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
        resolveLimits: (_agentId, ctx) =>
          ctx.task.title === "ErrorBreak"
            ? { maxSteps: 5, maxConsecutiveToolErrors: 2 }
            : { maxSteps: 1, maxConsecutiveToolErrors: 3 },
        resolveTools: () => ({
          tools: {
            broken_tool: tool({
              description: "Always returns error",
              inputSchema: z.object({}),
              execute: async () => ({ isError: true, message: "boom" }),
            }),
            write_item: tool({
              description: "Serialized write",
              inputSchema: z.object({ id: z.string() }),
              execute: async ({ id }) => {
                writeTimeline.push(`start:${id}`);
                await new Promise((r) => setTimeout(r, 15));
                writeTimeline.push(`end:${id}`);
                return { ok: true, id };
              },
            }),
          },
          writeTools: new Set(["write_item"]),
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession();
    const tFail = kernel.submitTask({
      sessionId: ses.id,
      title: "ErrorBreak",
      goal: "Trigger consecutive errors",
    });
    await kernel.waitForIdle();
    expect(kernel.store.getTaskOrThrow(tFail.id).status).toBe("failed");
    expect(kernel.store.getTaskOrThrow(tFail.id).error).toContain("consecutive tool error");

    const tLimit = kernel.submitTask({
      sessionId: ses.id,
      title: "StepLimitAndBarrier",
      goal: "Run two writes then summarize on step limit",
    });
    await kernel.waitForIdle();
    expect(writeTimeline).toEqual(["start:A", "end:A", "start:B", "end:B"]);
    expect(kernel.store.getTaskOrThrow(tLimit.id).status).toBe("completed");
    expect(kernel.store.getTaskOrThrow(tLimit.id).outcomeSummary).toBe("STEP_LIMIT_SUMMARY_OK");

    await kernel.shutdown();
  });

  it("emits matching error tool.result when SecurityGateway denies a tool call and keeps next turn valid", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    kernel.security.registerGuard({
      id: "deny-blocked-tool",
      stage: "hard",
      checkpoint: "pretool.resource",
      evaluate(req) {
        if (req.toolName === "blocked_tool") {
          return { action: "deny", reason: "Importing 'subprocess' is forbidden" };
        }
        return null;
      },
    });

    let llmCalls = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        llmCalls++;
        if (llmCalls === 1) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: "tc_denied_1",
              toolName: "blocked_tool",
              input: JSON.stringify({ code: "import subprocess" }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: FINISH_STOP.usage,
            },
          ]);
        }
        return streamChunks([
          { type: "text-start", id: `t_${llmCalls}` },
          { type: "text-delta", id: `t_${llmCalls}`, delta: `Turn reply ${llmCalls}` },
          { type: "text-end", id: `t_${llmCalls}` },
          FINISH_STOP,
        ]);
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
        resolveTools: () => ({
          tools: {
            blocked_tool: tool({
              description: "Blocked by hard guard",
              inputSchema: z.object({ code: z.string() }),
              execute: async () => ({ ok: true }),
            }),
          },
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession();
    const task1 = kernel.submitTask({
      sessionId: ses.id,
      title: "Denied tool turn",
      goal: "Run blocked tool",
      strategy: "react",
    });
    await kernel.waitForIdle();
    expect(kernel.store.getTaskOrThrow(task1.id).status).toBe("completed");

    const evs = kernel.store.listSessionEvents(ses.id);
    const tc = evs.find((e) => e.eventType === "tool.call");
    const tr = evs.find((e) => e.eventType === "tool.result");
    expect(tc).toBeDefined();
    expect(tr).toBeDefined();
    expect(
      tr!.payload as {
        toolCallId: string;
        ok?: boolean;
        result: { code: string; message: string };
      },
    ).toMatchObject({
      toolCallId: "tc_denied_1",
      ok: false,
      result: {
        code: "POLICY_DENIED",
        message: "Importing 'subprocess' is forbidden",
      },
    });

    // Follow-up turn in the same session must succeed cleanly without AI_MissingToolResultsError.
    const task2 = kernel.submitTask({
      sessionId: ses.id,
      title: "Second turn",
      goal: "Continue after denied tool",
      strategy: "react",
    });
    await kernel.waitForIdle();
    expect(kernel.store.getTaskOrThrow(task2.id).status).toBe("completed");

    await kernel.shutdown();
  });

  it("passes image attachments as multimodal parts to the model and replays them in history", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const { blobRef } = kernel.store.blobs.maybeExternalize(pngBytes, "image/png");
    expect(blobRef).toBeDefined();

    const seenPrompts: unknown[][] = [];
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        seenPrompts.push(prompt as unknown[]);
        return streamChunks([
          { type: "text-start", id: "img_t1" },
          { type: "text-delta", id: "img_t1", delta: "Saw your PNG image." },
          { type: "text-end", id: "img_t1" },
          FINISH_STOP,
        ]);
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession();
    const att = {
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: pngBytes.byteLength,
      blobPath: blobRef!.path.replace(/\\/g, "/"),
    };
    const task1 = kernel.submitTask({
      sessionId: ses.id,
      title: "Inspect image",
      goal: "Describe this screenshot",
      input: { attachments: [att] },
      strategy: "react",
    });
    await kernel.waitForIdle();
    expect(kernel.store.getTaskOrThrow(task1.id).status).toBe("completed");

    // Turn 2 replays Turn 1's user message with the same image part from BlobStore.
    const task2 = kernel.submitTask({
      sessionId: ses.id,
      title: "Follow up",
      goal: "What color is the top bar?",
      strategy: "react",
    });
    await kernel.waitForIdle();
    expect(kernel.store.getTaskOrThrow(task2.id).status).toBe("completed");

    expect(seenPrompts).toHaveLength(2);
    const firstUserMsg = seenPrompts[0]!.find((m) => (m as { role?: string }).role === "user") as {
      content: Array<{ type: string; mediaType?: string }>;
    };
    expect(Array.isArray(firstUserMsg.content)).toBe(true);
    expect(firstUserMsg.content.some((p) => p.type === "file" && p.mediaType === "image/png")).toBe(
      true,
    );

    const replayedUserMsg = seenPrompts[1]!.find(
      (m) => (m as { role?: string }).role === "user",
    ) as { content: Array<{ type: string; mediaType?: string }> };
    expect(
      replayedUserMsg.content.some((p) => p.type === "file" && p.mediaType === "image/png"),
    ).toBe(true);

    await kernel.shutdown();
  });

  it("captures streamText error parts as failed tasks with structured run.failed metadata", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });

    const apiErr = Object.assign(new Error("messages[1].content must be a string"), {
      statusCode: 400,
      url: "https://api.groq.com/openai/v1/chat/completions",
      isRetryable: false,
      requestBodyValues: { model: "openai/gpt-oss-20b" },
      responseBody: '{"error":{"message":"messages[1].content must be a string"}}',
    });

    const model = new MockLanguageModelV4({
      doStream: async () => {
        throw apiErr;
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const emitted: Array<{ type: string; payload: unknown }> = [];
    kernel.on("event", (ev) => emitted.push({ type: ev.type, payload: ev.payload }));

    const ses = kernel.createSession();
    const task = kernel.submitTask({
      sessionId: ses.id,
      title: "Vision error",
      goal: "What animal is this?",
      strategy: "react",
    });
    await kernel.waitForIdle();

    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("failed");
    const failedEvt = emitted.find((e) => e.type === "run.failed");
    expect(failedEvt).toBeDefined();
    expect(failedEvt!.payload).toMatchObject({
      error: "messages[1].content must be a string",
      code: "UNSUPPORTED_MODALITY",
      title: "Unsupported Model Input",
      statusCode: 400,
      retryable: false,
    });
    expect(String((failedEvt!.payload as { hint?: string }).hint)).toContain("vision");
    expect(String((failedEvt!.payload as { details?: string }).details)).toContain(
      "messages[1].content must be a string",
    );

    await kernel.shutdown();
  });

  it("sends exactly one tool-result on HITL approval resume without synthetic interruption", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    kernel.security.setGrant({ agentId: "worker", allowWrites: false, approvalMode: "auto" });

    let capturedResumePrompt: unknown[] = [];
    let callCount = 0;
    const model = new MockLanguageModelV4({
      doStream: async (opts) => {
        callCount++;
        if (callCount === 1) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: "tc_approve_1",
              toolName: "write_note",
              input: JSON.stringify({ text: "hello" }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
            },
          ]);
        }
        capturedResumePrompt = opts.prompt;
        return streamChunks([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "Done." },
          { type: "text-end", id: "t1" },
          FINISH_STOP,
        ]);
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
        resolveTools: () => ({
          tools: {
            write_note: tool({
              description: "Write a note",
              inputSchema: z.object({ text: z.string() }),
              execute: async () => ({ written: true }),
            }),
          },
          writeTools: new Set(["write_note"]),
          approvalTools: new Set(),
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession({ activeAgentId: "worker" });
    const task = kernel.submitTask({
      sessionId: ses.id,
      title: "Approve write",
      goal: "Write a note",
    });
    await kernel.waitForIdle();
    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");

    const pending = kernel.store.listInteractions({ taskId: task.id, status: "pending" })[0]!;
    kernel.resolveInteraction(pending.id, { approved: true });
    await kernel.waitForIdle();
    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("completed");

    const toolResults = capturedResumePrompt.flatMap((m) => {
      const msg = m as { role?: string; content?: unknown[] };
      if (msg.role !== "tool" || !Array.isArray(msg.content)) return [];
      return msg.content.filter(
        (p) => (p as { toolCallId?: string }).toolCallId === "tc_approve_1",
      );
    });
    expect(toolResults).toHaveLength(1);
    expect(JSON.stringify(toolResults[0])).toContain("written");
    expect(JSON.stringify(toolResults[0])).not.toContain("interrupted");

    await kernel.shutdown();
  });

  it("runs maxSteps summary inside the main loop with full tool results, output redaction, and token accounting (P1-3)", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const streamedDeltas: string[] = [];
    kernel.on("event", (ev) => {
      if (ev.type === "text.delta") streamedDeltas.push(ev.payload.delta);
    });

    let callCount = 0;
    let summaryPromptJson = "";
    const model = new MockLanguageModelV4({
      doStream: async (opts) => {
        callCount++;
        if (callCount === 1) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: "tc_ping_1",
              toolName: "ping_tool",
              input: "{}",
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: FINISH_STOP.usage,
            },
          ]);
        }
        summaryPromptJson = JSON.stringify(opts.prompt);
        return streamChunks([
          { type: "text-start", id: "t_sum" },
          { type: "text-delta", id: "t_sum", delta: "Result was PONG42, secret=TOP_SECRET_999." },
          { type: "text-end", id: "t_sum" },
          FINISH_STOP,
        ]);
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
        resolveLimits: () => ({ maxSteps: 1 }),
        redactText: (text) => text.replaceAll("TOP_SECRET_999", "[REDACTED]"),
        resolveTools: () => ({
          tools: {
            ping_tool: tool({
              description: "Ping tool",
              inputSchema: z.object({}),
              execute: async () => ({ pong: "PONG42" }),
            }),
          },
          writeTools: new Set(),
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession({ activeAgentId: "worker" });
    const task = kernel.submitTask({
      sessionId: ses.id,
      title: "Max steps summary",
      goal: "Ping once",
    });
    await kernel.waitForIdle();

    expect(callCount).toBe(2);
    // Summary step received the last tool result (PONG42) and step-limit prompt.
    expect(summaryPromptJson).toContain("PONG42");
    expect(summaryPromptJson).toContain("Step limit reached");

    // Both streamed deltas and persisted text.message are redacted.
    expect(streamedDeltas.join("")).not.toContain("TOP_SECRET_999");
    expect(streamedDeltas.join("")).toContain("[REDACTED]");
    const doneTask = kernel.store.getTaskOrThrow(task.id);
    expect(doneTask.status).toBe("completed");
    expect(doneTask.outcomeSummary).toContain("[REDACTED]");
    expect(doneTask.outcomeSummary).not.toContain("TOP_SECRET_999");

    // Summary step was checkpointed into step.messages with token usage accounted.
    const stepMsgEvents = kernel.store
      .listTaskEvents(task.id)
      .filter((e) => e.eventType === "step.messages");
    expect(stepMsgEvents).toHaveLength(2);
    const runs = kernel.store.listRuns({ taskId: task.id });
    expect(runs[0]?.usage?.totalTokens).toBeGreaterThan(15);

    await kernel.shutdown();
  });
});
