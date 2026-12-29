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
  createPlanExecuteStrategy,
  createReactStrategy,
  createSupervisorStrategy,
} from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-strat-"));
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

const resolveReactTarget = (targetId: string) => ({
  agentId: targetId,
  executorKind: "builtin",
  strategy: "react" as const,
  approvalMode: null,
  approvalModeSource: null,
});

describe("Supervisor and Plan-Execute strategy hardening", () => {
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
        resolveDelegateTarget: resolveReactTarget,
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

  it("resumes Plan-Execute in synthesis phase after crash and marks missing-child running steps as failed", async () => {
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
        resolveDelegateTarget: resolveReactTarget,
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
        resolveDelegateTarget: resolveReactTarget,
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

  it("preserves failed child status in plan_execute plan steps", async () => {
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
      resolveDelegateTarget: resolveReactTarget,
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
      expect(finalTask.status).toBe("failed");
      expect(finalTask.outcomeSummary).toContain("Synthesized report.");
      expect(finalTask.plan?.find((s) => s.id === "s1")?.status).toBe("done");
      expect(finalTask.plan?.find((s) => s.id === "s2")?.status).toBe("failed");
    } finally {
      await kernel.shutdown();
    }
  });

  it("enforces delegation depth limit and splits oversized ready waves in plan_execute (P2-4)", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });

    let callIdx = 0;
    const seenToolResults: string[] = [];
    const model = new MockLanguageModelV4({
      doStream: async (opts) => {
        callIdx++;
        const promptText = JSON.stringify(opts.prompt);
        if (promptText.includes("Delegation depth limit reached")) {
          seenToolResults.push(promptText);
          return streamChunks([
            { type: "text-start", id: `d_${callIdx}` },
            { type: "text-delta", id: `d_${callIdx}`, delta: "Cannot nest further." },
            { type: "text-end", id: `d_${callIdx}` },
            FINISH_STOP,
          ]);
        }
        if (promptText.includes("Nested depth test")) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: `tc_nest_${callIdx}`,
              toolName: "submit_plan",
              input: JSON.stringify({
                steps: [{ id: "n1", title: "Nested child", agentId: "planner" }],
              }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: FINISH_STOP.usage,
            },
          ]);
        }
        if (promptText.includes("Run 10 parallel steps") && !promptText.includes("Synthesize")) {
          const steps = Array.from({ length: 10 }, (_, i) => ({
            id: `w${i + 1}`,
            title: `Wave Step ${i + 1}`,
          }));
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: `tc_wide_${callIdx}`,
              toolName: "submit_plan",
              input: JSON.stringify({ steps }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: FINISH_STOP.usage,
            },
          ]);
        }
        return streamChunks([
          { type: "text-start", id: `ok_${callIdx}` },
          { type: "text-delta", id: `ok_${callIdx}`, delta: "OK" },
          { type: "text-end", id: `ok_${callIdx}` },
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
        strategy: targetId === "planner" ? ("plan_execute" as const) : ("react" as const),
        approvalMode: null,
        approvalModeSource: null,
      }),
    };
    exec.registerStrategy(createReactStrategy(deps));
    exec.registerStrategy(createPlanExecuteStrategy(deps));
    kernel.registerExecutor(exec);
    kernel.boot();

    try {
      // 1. Depth limit: create a task chain at depth 3 (MAX_DELEGATION_DEPTH) -> submit_plan rejected.
      const ses = kernel.createSession({ activeAgentId: "planner" });
      const d0 = kernel.store.createTask({
        sessionId: ses.id,
        title: "D0",
        goal: "d0",
        status: "sleeping",
      });
      const d1 = kernel.store.createTask({
        sessionId: ses.id,
        parentTaskId: d0.id,
        title: "D1",
        goal: "d1",
        status: "sleeping",
      });
      const d2 = kernel.store.createTask({
        sessionId: ses.id,
        parentTaskId: d1.id,
        title: "D2",
        goal: "d2",
        status: "sleeping",
      });
      const d3 = kernel.submitTask({
        sessionId: ses.id,
        parentTaskId: d2.id,
        title: "D3",
        goal: "Nested depth test",
        strategy: "plan_execute",
      });
      await kernel.waitForIdle();
      expect(seenToolResults.length).toBeGreaterThanOrEqual(1);
      expect(kernel.store.getTaskOrThrow(d3.id).status).toBe("failed");
      expect(kernel.store.listTasks({ parentTaskId: d3.id })).toHaveLength(0);

      // 2. Active child cap: 10 ready steps exceed MAX_ACTIVE_CHILDREN_PER_ROOT (8) -> split across 2 waves.
      const wideSes = kernel.createSession({ activeAgentId: "planner" });
      const wideTask = kernel.submitTask({
        sessionId: wideSes.id,
        title: "Wide Plan",
        goal: "Run 10 parallel steps",
        strategy: "plan_execute",
      });
      await kernel.waitForIdle();

      const confirm = kernel.store.listInteractions({ taskId: wideTask.id, status: "pending" })[0]!;
      kernel.resolveInteraction(confirm.id, { approved: true });
      await kernel.waitForIdle();

      const finalWide = kernel.store.getTaskOrThrow(wideTask.id);
      expect(finalWide.status).toBe("completed");
      expect(finalWide.plan).toHaveLength(10);
      expect(finalWide.plan?.every((s) => s.status === "done")).toBe(true);

      const children = kernel.store.listTasks({ parentTaskId: wideTask.id });
      expect(children).toHaveLength(10);
      const groupCounts = new Map<string, number>();
      for (const c of children) {
        if (c.joinGroupId) {
          groupCounts.set(c.joinGroupId, (groupCounts.get(c.joinGroupId) ?? 0) + 1);
        }
      }
      // 10 steps split into wave of 8 + wave of 2.
      expect([...groupCounts.values()].sort((a, b) => b - a)).toEqual([8, 2]);
    } finally {
      await kernel.shutdown();
    }
  });
});
