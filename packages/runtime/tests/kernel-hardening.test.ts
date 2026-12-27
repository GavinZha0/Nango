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
  createPlanExecuteStrategy,
  createReactStrategy,
  createSupervisorStrategy,
  resolveLanguageModel,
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

    // Enqueue a durable follow-up before Turn 1 finishes -> auto-dispatched by kernel on session.idle.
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
    kernel.store.updateTask(parent.id, {
      plan: [{ id: "s1", title: "Step 1", status: "running" }],
    });
    kernel.store.createTask({
      sessionId: ses.id,
      parentTaskId: parent.id,
      title: "Child 1",
      goal: "Do step 1",
      status: "completed",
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
        const plan = text.includes("add security check")
          ? [
              { id: "s1", title: "Step 1", status: "pending" },
              { id: "s2", title: "Security Check", status: "pending" },
            ]
          : [{ id: "s1", title: "Step 1", status: "pending" }];
        return streamChunks([
          { type: "text-start", id: "p1" },
          { type: "text-delta", id: "p1", delta: JSON.stringify(plan) },
          { type: "text-end", id: "p1" },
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
});
