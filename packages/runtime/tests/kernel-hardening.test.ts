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
  OutputReaderToolProvider,
  ToolInvoker,
  compactMessages,
  composePrompt,
  createPlanExecuteStrategy,
  createReactStrategy,
  createSupervisorStrategy,
  resolveLanguageModel,
  sanitizeExternalOutput,
} from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-harden-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function streamChunks(chunks: Parameters<typeof simulateReadableStream>[0]["chunks"]) {
  return { stream: simulateReadableStream({ chunks }) };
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

    // Kernel emits followup.ready on session.idle; runtime resolves target/strategy and submits.
    kernel.on("followup.ready", (f: { sessionId: string; userId: string; text: string }) => {
      kernel.submitTask({
        sessionId: f.sessionId,
        userId: f.userId,
        title: f.text.slice(0, 60),
        goal: f.text,
        strategy: "react",
      });
    });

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
          allowWrites: false,
          approvalMode: "auto",
          mcpServers: [],
          skills: [],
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
        allowWrites: false,
        approvalMode: "auto",
        mcpServers: [],
        skills: [],
        systemPrompt: "",
        sourcePath: "",
      },
      vault,
    });
    expect(typeof real === "object" && "modelId" in real ? real.modelId : "").toBe("qwen2.5:7b");
  });

  it("stops supervisor streamText immediately after ask() and skips sibling tools", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    let llmCalls = 0;
    let siblingExecuted = false;

    const model = new MockLanguageModelV4({
      doStream: async () => {
        llmCalls++;
        return streamChunks([
          {
            type: "tool-call",
            toolCallId: "tc_ask",
            toolName: "ask",
            input: JSON.stringify({ kind: "question", title: "Need input", payload: {} }),
          },
          {
            type: "tool-call",
            toolCallId: "tc_after",
            toolName: "sibling_read",
            input: JSON.stringify({}),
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
      createSupervisorStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
        resolveDelegateTarget: (targetId) => ({
          agentId: targetId,
          executorKind: "builtin",
          strategy: "react",
          approvalMode: null,
          approvalModeSource: null,
        }),
        resolveTools: () => ({
          tools: {
            sibling_read: tool({
              description: "Should not run after ask()",
              inputSchema: z.object({}),
              execute: async () => {
                siblingExecuted = true;
                return { ok: true };
              },
            }),
          },
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession();
    const task = kernel.submitTask({
      sessionId: ses.id,
      title: "Supervisor ask",
      goal: "Ask user",
      strategy: "supervisor",
    });
    await kernel.waitForIdle();

    expect(llmCalls).toBe(1);
    expect(siblingExecuted).toBe(false);
    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");
    await kernel.shutdown();
  });

  it("resumes Plan-Execute in synthesis phase after crash even when join inbox item is no longer unread", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const seenSystems: string[] = [];

    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const sys = prompt.find((m) => m.role === "system");
        seenSystems.push(typeof sys?.content === "string" ? sys.content : "");
        return streamChunks([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "SYNTHESIS_RETRY_OK" },
          { type: "text-end", id: "t1" },
          FINISH_STOP,
        ]);
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createPlanExecuteStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
        resolveDelegateTarget: (targetId) => ({
          agentId: targetId,
          executorKind: "builtin",
          strategy: "react",
          approvalMode: null,
          approvalModeSource: null,
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession();
    const parent = kernel.store.createTask({
      sessionId: ses.id,
      title: "Plan Parent",
      goal: "Analyze",
      strategy: "plan_execute",
      status: "failed",
      error: "process_crashed",
    });
    const child1 = kernel.store.createTask({
      sessionId: ses.id,
      parentTaskId: parent.id,
      title: "Child 1",
      goal: "Do step 1",
      status: "completed",
    });
    kernel.store.updateTask(parent.id, {
      plan: [{ id: "s1", title: "Step 1", status: "running", taskId: child1.id }],
    });
    // Simulate join_group.completed already drained to 'injected' before crash.
    const { record } = kernel.store.enqueueInbox({
      sessionId: ses.id,
      source: "task_result",
      eventType: "join_group.completed",
      dedupeKey: "grp_retry_done",
      payload: { joinGroupId: "grp_retry" },
    });
    kernel.store.markInboxStatus([record.id], "injected");

    kernel.retryTask(parent.id);
    await kernel.waitForIdle();

    expect(seenSystems[0]).toContain("Synthesize");
    expect(kernel.store.getTaskOrThrow(parent.id).status).toBe("completed");
    expect(kernel.store.getTaskOrThrow(parent.id).outcomeSummary).toBe("SYNTHESIS_RETRY_OK");

    // Verify a running step whose child task is missing is marked 'failed', NEVER 'done'.
    const orphanParent = kernel.store.createTask({
      sessionId: ses.id,
      title: "Orphan Plan Parent",
      goal: "Analyze missing child",
      strategy: "plan_execute",
      status: "failed",
      error: "process_crashed",
    });
    kernel.store.createTask({
      sessionId: ses.id,
      parentTaskId: orphanParent.id,
      title: "Other Done Child",
      goal: "Done",
      status: "completed",
    });
    kernel.store.updateTask(orphanParent.id, {
      plan: [
        { id: "s_missing", title: "Missing Step", status: "running", taskId: "tsk_nonexistent" },
      ],
    });
    kernel.retryTask(orphanParent.id);
    await kernel.waitForIdle();
    const orphanAfter = kernel.store.getTaskOrThrow(orphanParent.id);
    expect(orphanAfter.status).toBe("failed");
    expect(orphanAfter.plan?.[0]?.status).toBe("failed");
    await kernel.shutdown();
  });

  it("enforces maxConsecutiveToolErrors circuit-breaker, maxSteps prefix-cache summary, RW barrier, and SecurityGateway guards", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });

    // 1. SecurityGateway hard guard cannot be bypassed even under approvalMode: "never".
    kernel.security.setGrant({ agentId: "supervisor", allowWrites: true, approvalMode: "never" });
    kernel.security.registerGuard({
      id: "sql-readonly",
      stage: "hard",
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
    ).toEqual({ action: "deny", reason: "DDL blocked by sql-readonly guard" });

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

  it("re-plans in Plan-Execute when plan_confirm is rejected with feedback", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const seenPrompts: string[] = [];

    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const text = JSON.stringify(prompt);
        seenPrompts.push(text);
        const steps = text.includes("add security check")
          ? [
              { id: "s1", title: "Step 1" },
              { id: "s2", title: "Security Check" },
            ]
          : [{ id: "s1", title: "Step 1" }];
        return streamChunks([
          {
            type: "tool-call",
            toolCallId: `tc_plan_${seenPrompts.length}`,
            toolName: "submit_plan",
            input: JSON.stringify({ steps }),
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
      createPlanExecuteStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
        resolveDelegateTarget: (targetId) => ({
          agentId: targetId,
          executorKind: "builtin",
          strategy: "react",
          approvalMode: null,
          approvalModeSource: null,
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession();
    const task = kernel.submitTask({
      sessionId: ses.id,
      title: "Plan Rework",
      goal: "Build feature",
      strategy: "plan_execute",
    });
    await kernel.waitForIdle();

    const firstConfirm = kernel.store.listInteractions({ taskId: task.id, status: "pending" })[0]!;
    expect(kernel.store.getTaskOrThrow(task.id).plan).toHaveLength(1);

    // Reject with feedback -> re-plans instead of cancelling.
    kernel.resolveInteraction(firstConfirm.id, {
      approved: false,
      feedback: "Please add security check",
    });
    await kernel.waitForIdle();

    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");
    expect(kernel.store.getTaskOrThrow(task.id).plan).toHaveLength(2);
    expect(seenPrompts[1]).toContain("add security check");

    await kernel.shutdown();
  });

  it("emits matching error tool.result when SecurityGateway denies a tool call and keeps next turn valid", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    kernel.security.registerGuard({
      id: "deny-blocked-tool",
      stage: "hard",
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
        isError?: boolean;
        result: { status: string; message: string };
      },
    ).toMatchObject({
      toolCallId: "tc_denied_1",
      isError: true,
      result: {
        status: "denied",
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

  it("keeps fresh tool results intact under budget without false BlobStore hints (P0-5)", () => {
    const marker = "__TAIL_MARKER_END__";
    const payload = `${"x".repeat(5_000)}${marker}`;
    const res = compactMessages([
      { role: "user", content: "Read the file" },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "tc_1", toolName: "read_file", input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc_1",
            toolName: "read_file",
            output: { type: "text", value: payload },
          },
        ],
      },
    ]);
    expect(res.compacted).toBe(false);
    expect(JSON.stringify(res.messages)).toContain(marker);
    expect(JSON.stringify(res.messages)).not.toContain("full output in BlobStore");
  });

  it("sends exactly one tool-result on HITL approval resume without synthetic interruption (P0-11)", async () => {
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

  it("preserves failed child status in plan_execute plan steps (P0-10)", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });

    let planTurn = 0;
    const model = new MockLanguageModelV4({
      doStream: async (opts) => {
        const promptText = JSON.stringify(opts.prompt);
        if (promptText.includes("Execute plan step: Step fail")) {
          throw new Error("child exploded");
        }
        planTurn++;
        if (planTurn === 1) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: "tc_plan_fail",
              toolName: "submit_plan",
              input: JSON.stringify({
                steps: [
                  { id: "s1", title: "Step ok" },
                  { id: "s2", title: "Step fail" },
                ],
              }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: FINISH_STOP.usage,
            },
          ]);
        }
        return streamChunks([
          { type: "text-start", id: `t${planTurn}` },
          { type: "text-delta", id: `t${planTurn}`, delta: "Synthesized report." },
          { type: "text-end", id: `t${planTurn}` },
          FINISH_STOP,
        ]);
      },
    });

    const exec = new BuiltinExecutor();
    const deps = {
      store: kernel.store,
      inbox: kernel.inbox,
      resolveModel: () => model,
      resolveDelegateTarget: (targetId: string) => ({
        agentId: targetId,
        executorKind: "builtin",
        strategy: "react" as const,
        approvalMode: null,
        approvalModeSource: null,
      }),
    };
    exec.registerStrategy(createReactStrategy(deps));
    exec.registerStrategy(createPlanExecuteStrategy(deps));
    kernel.registerExecutor(exec);
    kernel.boot();

    try {
      const ses = kernel.createSession();
      const task = kernel.submitTask({
        sessionId: ses.id,
        title: "Plan with failure",
        goal: "Run two steps",
        strategy: "plan_execute",
      });
      await kernel.waitForIdle();

      const confirm = kernel.store.listInteractions({ taskId: task.id, status: "pending" })[0]!;
      kernel.resolveInteraction(confirm.id, { approved: true });
      await kernel.waitForIdle();

      const finalTask = kernel.store.getTaskOrThrow(task.id);
      // O-3a / Phase 3 Exit Test 2: synthesis reports the failure, and parent is NOT marked completed.
      expect(finalTask.status).toBe("failed");
      expect(finalTask.outcomeSummary).toContain("Synthesized report.");
      expect(finalTask.plan?.find((s) => s.id === "s1")?.status).toBe("done");
      expect(finalTask.plan?.find((s) => s.id === "s2")?.status).toBe("failed");
    } finally {
      await kernel.shutdown();
    }
  });

  it("enforces task-bound chat approval override without leaking to schedules and redacts streamed secrets (I-3, I-6)", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    kernel.security.setGrant({ agentId: "worker", allowWrites: false, approvalMode: "auto" });

    const secret = "sk-live-secret-token-987654";
    let callIdx = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        callIdx++;
        if (callIdx === 1 || callIdx === 3) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: `tc_w_${callIdx}`,
              toolName: "write_note",
              input: JSON.stringify({ text: "ok" }),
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
        return streamChunks([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: `Echoed ${secret}` },
          { type: "text-end", id: "t1" },
          FINISH_STOP,
        ]);
      },
    });

    const deltas: string[] = [];
    kernel.on("event", (ev: { type: string; payload: unknown }) => {
      if (ev.type === "text.delta") {
        deltas.push(String((ev.payload as { delta?: string }).delta ?? ""));
      }
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
        redactText: (t) => t.replaceAll(secret, "[REDACTED]"),
        resolveTools: () => ({
          tools: {
            write_note: tool({
              description: "Write a note",
              inputSchema: z.object({ text: z.string() }),
              execute: async () => ({ ok: true }),
            }),
          },
          writeTools: new Set(["write_note"]),
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    try {
      const ses = kernel.createSession({ activeAgentId: "worker" });
      // Interactive task with chat override 'never' runs write without suspending and writes audit event.
      const interactive = kernel.submitTask({
        sessionId: ses.id,
        title: "Interactive override",
        goal: "Write note",
        unattended: false,
        approvalMode: "never",
        approvalModeSource: "chat_override",
      });
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(interactive.id).status).toBe("completed");
      expect(kernel.store.getTaskOrThrow(interactive.id).approvalMode).toBe("never");
      expect(
        kernel.store
          .listTaskEvents(interactive.id)
          .some((e) => e.eventType === "policy.approval_mode"),
      ).toBe(true);

      // I-6: Streamed text.delta and persisted text.message must redact the secret.
      expect(deltas.join("")).not.toContain(secret);
      expect(deltas.join("")).toContain("[REDACTED]");
      const assistantMsg = kernel.store
        .listTaskEvents(interactive.id)
        .find(
          (e) =>
            e.eventType === "text.message" && (e.payload as { role?: string }).role === "assistant",
        );
      expect(String((assistantMsg?.payload as { text?: string })?.text)).not.toContain(secret);
      expect(String((assistantMsg?.payload as { text?: string })?.text)).toContain("[REDACTED]");

      // Unattended task on the same session/agent NEVER inherits chat_override -> must suspend for approval.
      const scheduled = kernel.submitTask({
        sessionId: ses.id,
        title: "Scheduled write",
        goal: "Write note",
        unattended: true,
        approvalMode: "never",
        approvalModeSource: "chat_override",
      });
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(scheduled.id).approvalMode).toBeNull();
      expect(kernel.store.getTaskOrThrow(scheduled.id).status).toBe("waiting_interaction");
    } finally {
      await kernel.shutdown();
    }
  });

  it("rechecks policy on HITL approval resume, redacts thrown tool errors, and bounds large outputs with owner-checked read_tool_output (I-1, I-5)", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    kernel.security.setGrant({ agentId: "worker", allowWrites: false, approvalMode: "auto" });

    const secret = "sk-tool-error-secret-424242";
    const invoker = new ToolInvoker({
      security: kernel.security,
      blobs: kernel.blobs,
      sanitizeOutput: (_name, out) => sanitizeExternalOutput(out, [secret]),
    });

    let writeExecutedCount = 0;
    let modelTurn = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        modelTurn++;
        if (modelTurn === 1) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: "tc_wait_deny",
              toolName: "write_note",
              input: JSON.stringify({ text: "x" }),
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
        if (modelTurn === 2) {
          return streamChunks([
            { type: "text-start", id: "t2" },
            { type: "text-delta", id: "t2", delta: "Denied after policy update." },
            { type: "text-end", id: "t2" },
            FINISH_STOP,
          ]);
        }
        if (modelTurn === 3) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: "tc_big_out",
              toolName: "read_big",
              input: JSON.stringify({}),
            },
            {
              type: "tool-call",
              toolCallId: "tc_err_secret",
              toolName: "fail_secret",
              input: JSON.stringify({}),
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
        return streamChunks([
          { type: "text-start", id: "t4" },
          { type: "text-delta", id: "t4", delta: "Done." },
          { type: "text-end", id: "t4" },
          FINISH_STOP,
        ]);
      },
    });

    const tailMarker = "__END_OF_50KB_OUTPUT__";
    const bigText = `${"A".repeat(48_000)}${tailMarker}`;

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        invoker,
        resolveModel: () => model,
        resolveTools: () => ({
          tools: {
            write_note: tool({
              description: "Write a note",
              inputSchema: z.object({ text: z.string() }),
              execute: async () => {
                writeExecutedCount++;
                return { written: true };
              },
            }),
            read_big: tool({
              description: "Return 50KB output",
              inputSchema: z.object({}),
              execute: async () => bigText,
            }),
            fail_secret: tool({
              description: "Throw error containing secret",
              inputSchema: z.object({}),
              execute: async () => {
                throw new Error(`Upstream failed with ${secret}`);
              },
            }),
          },
          writeTools: new Set(["write_note"]),
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    try {
      const ses = kernel.createSession({ userId: "alice", activeAgentId: "worker" });

      // 1. Policy changes while waiting for HITL approval -> approved resume MUST recheck and deny!
      const t1 = kernel.submitTask({
        sessionId: ses.id,
        title: "Wait then deny",
        goal: "Write note",
      });
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(t1.id).status).toBe("waiting_interaction");

      kernel.security.addRule({
        toolPattern: /^write_note$/,
        action: "deny",
        reason: "Locked by admin during wait",
      });
      const pending = kernel.store.listInteractions({ taskId: t1.id, status: "pending" })[0]!;
      kernel.resolveInteraction(pending.id, { approved: true });
      await kernel.waitForIdle();

      expect(writeExecutedCount).toBe(0);
      expect(kernel.store.listTaskEvents(t1.id).some((e) => e.eventType === "policy.denied")).toBe(
        true,
      );

      // 2. Large output bounded at production time + error secret redacted + owner-checked read_tool_output.
      const t2 = kernel.submitTask({
        sessionId: ses.id,
        title: "Big output & error redaction",
        goal: "Read big and fail",
      });
      await kernel.waitForIdle();

      const t2Events = kernel.store.listTaskEvents(t2.id);
      const bigResEvt = t2Events.find(
        (e) =>
          e.eventType === "tool.result" &&
          (e.payload as { toolCallId?: string }).toolCallId === "tc_big_out",
      );
      const bounded = (
        bigResEvt?.payload as {
          result?: { truncated?: boolean; blobRef?: string; previewTail?: string };
        }
      )?.result;
      expect(bounded?.truncated).toBe(true);
      expect(bounded?.previewTail).toContain(tailMarker);
      expect(bounded?.blobRef).toMatch(/^\d{4}-\d{2}\/[a-f0-9]{64}$/);

      const errResEvt = t2Events.find(
        (e) =>
          e.eventType === "tool.result" &&
          (e.payload as { toolCallId?: string }).toolCallId === "tc_err_secret",
      );
      expect(JSON.stringify(errResEvt?.payload)).not.toContain(secret);
      expect(JSON.stringify(errResEvt?.payload)).toContain("[REDACTED]");

      // Owner-checked read_tool_output: alice can page full content; bob and forged paths are rejected.
      const reader = new OutputReaderToolProvider({ store: kernel.store, blobs: kernel.blobs });
      const page = (await reader.invoke(
        "read_tool_output",
        { ref: bounded!.blobRef, offset: 47_990, limit: 100 },
        {
          sessionId: ses.id,
          userId: "alice",
          taskId: t2.id,
          runId: "r",
          agentId: "worker",
          workingDir: null,
          unattended: false,
          signal: new AbortController().signal,
        },
      )) as { content: string; hasMore: boolean };
      expect(page.content).toContain(tailMarker);
      expect(page.hasMore).toBe(false);

      await expect(
        reader.invoke(
          "read_tool_output",
          { ref: bounded!.blobRef },
          {
            sessionId: "other",
            userId: "bob",
            taskId: "t",
            runId: "r",
            agentId: "worker",
            workingDir: null,
            unattended: false,
            signal: new AbortController().signal,
          },
        ),
      ).rejects.toThrow(/not accessible/i);

      await expect(
        reader.invoke(
          "read_tool_output",
          { ref: "../../etc/passwd" },
          {
            sessionId: ses.id,
            userId: "alice",
            taskId: t2.id,
            runId: "r",
            agentId: "worker",
            workingDir: null,
            unattended: false,
            signal: new AbortController().signal,
          },
        ),
      ).rejects.toThrow(/Invalid tool output reference/i);
    } finally {
      await kernel.shutdown();
    }
  });

  it("replays grouped text+parallel tool calls faithfully across restart, returns ask as deferred tool-result, and keeps system prompt cache-stable (I-4, I-5)", async () => {
    const dir = makeTemp();
    let capturedResumePrompt: unknown[] = [];

    const makeModel = (phase: "before" | "after") =>
      new MockLanguageModelV4({
        doStream: async (opts) => {
          if (phase === "before") {
            return streamChunks([
              { type: "text-start", id: "txt1" },
              { type: "text-delta", id: "txt1", delta: "Checking both now." },
              { type: "text-end", id: "txt1" },
              {
                type: "tool-call",
                toolCallId: "tc_read_a",
                toolName: "read_info",
                input: JSON.stringify({}),
              },
              {
                type: "tool-call",
                toolCallId: "tc_write_b",
                toolName: "write_note",
                input: JSON.stringify({ text: "saved" }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: {
                  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 10, text: 10, reasoning: 0 },
                },
              },
            ]);
          }
          capturedResumePrompt = opts.prompt;
          return streamChunks([
            { type: "text-start", id: "txt2" },
            { type: "text-delta", id: "txt2", delta: "All done." },
            { type: "text-end", id: "txt2" },
            FINISH_STOP,
          ]);
        },
      });

    const makeTools = () => ({
      tools: {
        read_info: tool({
          description: "Read info",
          inputSchema: z.object({}),
          execute: async () => ({ info: "alpha" }),
        }),
        write_note: tool({
          description: "Write note",
          inputSchema: z.object({ text: z.string() }),
          execute: async () => ({ written: true }),
        }),
      },
      writeTools: new Set(["write_note"]),
    });

    // 1. Run until approval suspension on k1, then shut down k1 (simulate restart).
    const k1 = new NangoKernel({ dataDir: dir });
    k1.security.setGrant({ agentId: "worker", allowWrites: false, approvalMode: "auto" });
    const e1 = new BuiltinExecutor();
    e1.registerStrategy(
      createReactStrategy({
        store: k1.store,
        inbox: k1.inbox,
        resolveModel: () => makeModel("before"),
        resolveTools: makeTools,
      }),
    );
    k1.registerExecutor(e1);
    k1.boot();
    const ses = k1.createSession({ activeAgentId: "worker" });
    const task = k1.submitTask({
      sessionId: ses.id,
      title: "Parallel mixed turn",
      goal: "Read and write",
    });
    await k1.waitForIdle();
    expect(k1.store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");
    const pendingId = k1.store.listInteractions({ taskId: task.id, status: "pending" })[0]!.id;
    await k1.shutdown();

    // 2. Restart fresh k2, approve write_note, and inspect exact next model request.
    const k2 = new NangoKernel({ dataDir: dir });
    k2.security.setGrant({ agentId: "worker", allowWrites: false, approvalMode: "auto" });
    const e2 = new BuiltinExecutor();
    e2.registerStrategy(
      createReactStrategy({
        store: k2.store,
        inbox: k2.inbox,
        resolveModel: () => makeModel("after"),
        resolveTools: makeTools,
      }),
    );
    k2.registerExecutor(e2);
    k2.boot();
    try {
      k2.resolveInteraction(pendingId, { approved: true });
      await k2.waitForIdle();
      expect(k2.store.getTaskOrThrow(task.id).status).toBe("completed");

      const assistantMsgs = capturedResumePrompt.filter((m) => {
        const msg = m as { role?: string; content?: Array<{ type?: string; toolName?: string }> };
        if (msg.role !== "assistant") return false;
        if (
          Array.isArray(msg.content) &&
          msg.content.length === 1 &&
          msg.content[0]?.type === "tool-call" &&
          msg.content[0]?.toolName === "read_inbox"
        ) {
          return false;
        }
        return true;
      }) as Array<{
        role: string;
        content: Array<{ type: string; text?: string; toolCallId?: string }>;
      }>;
      expect(assistantMsgs).toHaveLength(1);
      const parts = assistantMsgs[0]!.content;
      expect(parts[0]?.type).toBe("text");
      expect(parts[0]?.text).toContain("Checking both now.");
      const callIds = parts.filter((p) => p.type === "tool-call").map((p) => p.toolCallId);
      expect(callIds).toEqual(["tc_read_a", "tc_write_b"]);

      const toolResults = capturedResumePrompt.flatMap((m) => {
        const msg = m as { role?: string; content?: Array<{ type?: string; toolCallId?: string }> };
        if (msg.role !== "tool" || !Array.isArray(msg.content)) return [];
        return msg.content.filter((p) => p.type === "tool-result");
      });
      expect(toolResults.filter((r) => r.toolCallId === "tc_read_a")).toHaveLength(1);
      expect(toolResults.filter((r) => r.toolCallId === "tc_write_b")).toHaveLength(1);
    } finally {
      await k2.shutdown();
    }

    // 3. Supervisor ask() returns answer as a deferred tool-result correlated to ask's toolCallId.
    const askDir = makeTemp();
    const kAsk = new NangoKernel({ dataDir: askDir });
    let askTurn = 0;
    let askResumePrompt: unknown[] = [];
    const askModel = new MockLanguageModelV4({
      doStream: async (opts) => {
        askTurn++;
        if (askTurn === 1) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: "tc_ask_env",
              toolName: "ask",
              input: JSON.stringify({
                kind: "question",
                title: "Which env?",
                payload: { options: ["staging", "prod"] },
              }),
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
        askResumePrompt = opts.prompt;
        return streamChunks([
          { type: "text-start", id: "a2" },
          { type: "text-delta", id: "a2", delta: "Using staging." },
          { type: "text-end", id: "a2" },
          FINISH_STOP,
        ]);
      },
    });
    const eAsk = new BuiltinExecutor();
    eAsk.registerStrategy(
      createSupervisorStrategy({
        store: kAsk.store,
        inbox: kAsk.inbox,
        resolveModel: () => askModel,
        resolveDelegateTarget: (targetId) => ({
          agentId: targetId,
          executorKind: "builtin",
          strategy: "react",
          approvalMode: null,
          approvalModeSource: null,
        }),
      }),
    );
    kAsk.registerExecutor(eAsk);
    kAsk.boot();
    try {
      const sesAsk = kAsk.createSession({ activeAgentId: "supervisor" });
      const askTask = kAsk.submitTask({
        sessionId: sesAsk.id,
        title: "Ask env",
        goal: "Deploy",
        strategy: "supervisor",
      });
      await kAsk.waitForIdle();
      const askInt = kAsk.store.listInteractions({ taskId: askTask.id, status: "pending" })[0]!;
      expect(askInt.toolCallId).toBe("tc_ask_env");

      kAsk.resolveInteraction(askInt.id, { env: "staging" });
      await kAsk.waitForIdle();

      const askResults = askResumePrompt.flatMap((m) => {
        const msg = m as { role?: string; content?: Array<{ type?: string; toolCallId?: string }> };
        if (msg.role !== "tool" || !Array.isArray(msg.content)) return [];
        return msg.content.filter((p) => p.toolCallId === "tc_ask_env");
      });
      expect(askResults).toHaveLength(1);
      expect(JSON.stringify(askResults[0])).toContain("staging");
      // Must NOT inject as an uncorrelated user message or duplicate inbox notification.
      const leakedUser = askResumePrompt.some(
        (m) =>
          (m as { role?: string; content?: unknown }).role === "user" &&
          (JSON.stringify((m as { content?: unknown }).content).includes("Interaction ") ||
            JSON.stringify((m as { content?: unknown }).content).includes("interaction.resolved")),
      );
      expect(leakedUser).toBe(false);
    } finally {
      await kAsk.shutdown();
    }

    // 4. Token-budget compaction: when lastInputTokens is under window threshold, large char counts
    // do NOT trigger premature char-budget compaction; when over threshold, blobRef is preserved.
    const underTokenBudget = compactMessages(
      [
        { role: "user", content: "Turn 0" },
        { role: "assistant", content: "A".repeat(20_000) },
        { role: "user", content: "Turn 1" },
        { role: "assistant", content: "B".repeat(20_000) },
        { role: "user", content: "Turn 2" },
        { role: "assistant", content: "ok" },
      ],
      { lastInputTokens: 12_000, contextWindowTokens: 128_000, keepRecent: 2 },
    );
    expect(underTokenBudget.compacted).toBe(false);

    const blobPreserved = compactMessages(
      [
        { role: "user", content: "Read big log" },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "tc_big", toolName: "read_file", input: {} }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "tc_big",
              toolName: "read_file",
              output: {
                type: "text",
                value: JSON.stringify({
                  truncated: true,
                  totalChars: 50_000,
                  blobRef: "2026-12/abcdef0123456789",
                  previewHead: "X".repeat(3_500),
                }),
              },
            },
          ],
        },
        { role: "user", content: "Next" },
        { role: "assistant", content: "Done" },
      ],
      { maxChars: 1_000, keepRecent: 2, toolResultMaxChars: 500 },
    );
    expect(blobPreserved.compacted).toBe(true);
    expect(JSON.stringify(blobPreserved.messages)).toContain("2026-12/abcdef0123456789");
    expect(JSON.stringify(blobPreserved.messages)).toContain("read_tool_output");

    const tokenCompacted = compactMessages(
      Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `Turn ${i}`,
      })),
      { lastInputTokens: 100_000, contextWindowTokens: 128_000, keepRecent: 4 },
    );
    expect(tokenCompacted.compacted).toBe(true);
    expect(tokenCompacted.compactedCount).toBe(8);

    const p1 = composePrompt({
      staticParts: ["Base agent prompt", "Skills catalog"],
      turnParts: ['## Active Workspace Context\n{"view":"agents"}'],
    });
    const p2 = composePrompt({
      staticParts: ["Base agent prompt", "Skills catalog"],
      turnParts: ['## Active Workspace Context\n{"view":"kb"}', "## Earlier Context Summary\n..."],
    });
    expect(p1.system).toBe(p2.system);
    expect(p1.turnContext).not.toBe(p2.turnContext);
  });
});
