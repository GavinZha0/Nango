import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NangoKernel } from "@nango/kernel";
import type { RunMetrics, ScheduleConfig } from "@nango/shared";
import { simulateReadableStream, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { z } from "zod";
import {
  BuiltinExecutor,
  LocalAuthManager,
  RuntimeGateway,
  ScheduleTrigger,
  WorkspaceManager,
  createPlanExecuteStrategy,
  createReactStrategy,
  createSupervisorStrategy,
  resolveSubmissionTarget,
  saveAgentFile,
  validatePlanDag,
} from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "nango-3a-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const FINISH_STOP = {
  type: "finish" as const,
  finishReason: { unified: "stop" as const, raw: "stop" },
  usage: {
    inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 6, text: 6, reasoning: 0 },
  },
};

const FINISH_TOOLS = {
  type: "finish" as const,
  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  },
};

const textStream = (text: string) => ({
  stream: simulateReadableStream({
    chunks: [
      { type: "text-start" as const, id: "t1" },
      { type: "text-delta" as const, id: "t1", delta: text },
      { type: "text-end" as const, id: "t1" },
      FINISH_STOP,
    ],
  }),
});

const toolCallStream = (toolCallId: string, toolName: string, input: unknown) => ({
  stream: simulateReadableStream({
    chunks: [
      {
        type: "tool-call" as const,
        toolCallId,
        toolName,
        input: JSON.stringify(input),
      },
      FINISH_TOOLS,
    ],
  }),
});

describe("Phase 3A: Target/Strategy Resolution (O-1a), Nango Delegation (O-2a), and Metrics (O-5a)", () => {
  it("resolves agent YAML strategy for chat and schedules and rejects unknown targets or strategies (O-1a)", async () => {
    const root = makeTemp();
    const dataDir = join(root, "data");
    const spaceDir = join(root, "space");

    saveAgentFile(spaceDir, "planner", {
      name: "Planner",
      role: "specialist",
      strategy: "plan_execute",
      credentialId: "mock",
      model: "mock-model",
      systemPrompt: "Plan tasks.",
    });

    const kernel = new NangoKernel({ dataDir });
    const workspace = new WorkspaceManager(spaceDir);
    const auth = new LocalAuthManager(dataDir);
    const { token } = auth.setup({
      email: "owner@example.com",
      displayName: "Owner",
      password: "password-123",
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => new MockLanguageModelV4({ doStream: async () => textStream("ok") }),
      }),
    );
    exec.registerStrategy(
      createPlanExecuteStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveDelegateTarget: (targetId) =>
          resolveSubmissionTarget({ workspace: workspace.getSnapshot(), targetId }),
        resolveModel: () =>
          new MockLanguageModelV4({
            doStream: async () =>
              toolCallStream("tc_o1a_plan", "submit_plan", {
                steps: [{ id: "s1", title: "Step 1" }],
              }),
          }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const gw = new RuntimeGateway({ kernel, workspace, auth });
    const { wsUrl } = await gw.start(0);

    try {
      // Unknown target / unsupported targetType / unknown strategy rejected cleanly
      expect(() =>
        resolveSubmissionTarget({ workspace: workspace.getSnapshot(), targetId: "missing-agent" }),
      ).toThrow(/Agent not found/);
      expect(() =>
        resolveSubmissionTarget({
          workspace: workspace.getSnapshot(),
          targetType: "workflow",
          targetId: "wf1",
        }),
      ).toThrow(/Unsupported target type/);
      expect(() =>
        resolveSubmissionTarget({
          workspace: workspace.getSnapshot(),
          targetId: "planner",
          requestedStrategy: "unknown_strat" as never,
        }),
      ).toThrow(/Unknown orchestration strategy/);

      // BuiltinExecutor rejects unknown strategy with no silent fallback to react
      const badSes = kernel.createSession({ activeAgentId: "planner" });
      const badTask = kernel.submitTask({
        sessionId: badSes.id,
        title: "Unknown strategy",
        goal: "Fail fast",
        executorKind: "builtin",
        strategy: "nonexistent_strategy" as never,
      });
      await kernel.waitForIdle();
      const badAfter = kernel.store.getTaskOrThrow(badTask.id);
      expect(badAfter.status).toBe("failed");
      expect(badAfter.error).toContain("Unknown orchestration strategy");

      // Chat run.start honors agent YAML strategy: plan_execute (not hardcoded react)
      const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${token}` } });
      await new Promise<void>((res, rej) => {
        ws.once("open", () => res());
        ws.once("error", rej);
      });
      const msgs: Array<Record<string, unknown>> = [];
      ws.on("message", (d) => msgs.push(JSON.parse(d.toString()) as Record<string, unknown>));
      const waitAck = (requestId: string) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("WS ack timeout")), 5000);
          const check = () => {
            const hit = msgs.find((m) => m.type === "rpc.ack" && m.requestId === requestId);
            if (hit) {
              clearTimeout(timer);
              ws.off("message", check);
              resolve(hit);
            }
          };
          ws.on("message", check);
          check();
        });

      ws.send(
        JSON.stringify({ type: "session.create", requestId: "c1", activeAgentId: "planner" }),
      );
      const c1 = await waitAck("c1");
      const sesId = (c1.data as { session: { id: string } }).session.id;

      ws.send(
        JSON.stringify({ type: "run.start", requestId: "r1", sessionId: sesId, goal: "Plan it" }),
      );
      const r1 = await waitAck("r1");
      const chatTask = (r1.data as { task: { id: string; strategy: string } }).task;
      expect(chatTask.strategy).toBe("plan_execute");
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(chatTask.id).status).toBe("waiting_interaction");
      ws.close();

      // ScheduleTrigger also honors agent YAML strategy: plan_execute
      const sched: ScheduleConfig = {
        id: "sched_plan",
        name: "Daily Plan",
        enabled: true,
        targetType: "agent",
        targetId: "planner",
        goal: "Run daily plan",
        startAt: "2026-01-01T00:00:00Z",
        timezone: "UTC",
        sourcePath: "",
      };
      const trigger = new ScheduleTrigger({
        kernel,
        getSchedules: () => [sched],
        resolveTarget: (s) =>
          resolveSubmissionTarget({
            workspace: workspace.getSnapshot(),
            targetType: s.targetType,
            targetId: s.targetId,
          }),
      });
      const schedTask = trigger.triggerNow("sched_plan");
      expect(schedTask.strategy).toBe("plan_execute");
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(schedTask.id).status).toBe("waiting_interaction");
    } finally {
      await gw.close();
      await kernel.shutdown();
      workspace.stop();
    }
  });

  it("Phase 3 Exit Test 1: sync delegation releases slot at concurrency 1 while second chat runs, enforces limits, and records comparison metrics (O-2a, O-5a)", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir, maxConcurrentRuns: 1 });
    const notifications: unknown[] = [];
    kernel.registerDeliveryChannel({
      id: "desktop",
      send: async (rec) => {
        notifications.push(rec);
      },
    });

    let childSawGoal = "";
    let secondTurnRan = false;
    let supervisorCalls = 0;
    const seenSupervisorTools = new Set<string>();

    const exec = new BuiltinExecutor();
    const deps = {
      store: kernel.store,
      inbox: kernel.inbox,
      resolveDelegateTarget: (targetId: string) => ({
        agentId: targetId,
        executorKind: "builtin",
        strategy: "react" as const,
        approvalMode: null,
        approvalModeSource: null,
      }),
      resolveModel: (
        agentId: string,
        ctx: { task: { id: string; goal: string; title: string }; resumeFromSleep?: boolean },
      ) =>
        new MockLanguageModelV4({
          doStream: async (opts) => {
            if (agentId === "supervisor") {
              for (const t of opts.tools ?? []) {
                if ("name" in t && typeof t.name === "string") seenSupervisorTools.add(t.name);
              }
              supervisorCalls++;
              // Turn 1: try self-delegation (denied), then sync-delegate to specialist.
              if (ctx.task.title === "Delegated Check") {
                if (!ctx.resumeFromSleep) {
                  if (supervisorCalls === 1) {
                    return toolCallStream("tc_self", "delegate", {
                      targetAgentId: "supervisor",
                      title: "Self loop",
                      goal: "Should be denied",
                      mode: "sync",
                    });
                  }
                  return toolCallStream("tc_sync_1", "delegate", {
                    targetAgentId: "specialist",
                    title: "Inspect logs",
                    goal: "Check error rate",
                    constraints: ["Read-only"],
                    expectedResult: "Short summary",
                    mode: "sync",
                  });
                }
                // Resumed after child finished: verify child outcome injected once via turnContext,
                // without duplicate inbox join_group.completed injection, and placed after prior history.
                const promptStr = JSON.stringify(opts.prompt);
                expect(promptStr).toContain("ERROR_RATE_0.1%");
                expect(promptStr).not.toContain("join_group.completed");
                const nonSys = opts.prompt.filter((m) => m.role !== "system");
                expect(JSON.stringify(nonSys[0])).toContain("PARENT_PRIVATE_CONTEXT");
                return textStream("Supervisor final: ERROR_RATE_0.1%");
              }

              if (ctx.task.title === "Background Notify") {
                const alreadySpawned =
                  kernel.store.listTasks({ parentTaskId: ctx.task.id }).length > 0;
                if (!alreadySpawned) {
                  return toolCallStream("tc_bg_1", "delegate", {
                    targetAgentId: "specialist",
                    title: "Nightly audit",
                    goal: "Audit metrics",
                    mode: "background_notify",
                  });
                }
                return textStream("Background job queued.");
              }
            }

            if (agentId === "specialist") {
              childSawGoal = ctx.task.goal;
              if (ctx.task.title === "Inspect logs") {
                // Verify parent transcript secret was NOT copied into child brief.
                expect(JSON.stringify(opts.prompt)).not.toContain("PARENT_PRIVATE_CONTEXT");
                return textStream("ERROR_RATE_0.1%");
              }
              return textStream("BG_AUDIT_COMPLETE");
            }

            if (agentId === "chat-2") {
              secondTurnRan = true;
              return textStream("SECOND_CHAT_OK");
            }

            return textStream("DIRECT_REACT_OK");
          },
        }),
    };
    exec.registerStrategy(createReactStrategy(deps));
    exec.registerStrategy(createSupervisorStrategy(deps));
    kernel.registerExecutor(exec);
    kernel.boot();

    try {
      // 1. Sync delegation under global concurrency = 1 + concurrent second chat session
      const ses1 = kernel.createSession({ activeAgentId: "supervisor" });
      kernel.store.appendRunEvent(
        kernel.store.createRun({
          taskId: kernel.store.createTask({
            sessionId: ses1.id,
            title: "Prior turn",
            goal: "PARENT_PRIVATE_CONTEXT",
            status: "completed",
          }).id,
          executorKind: "builtin",
          agentId: "supervisor",
        }).id,
        0,
        "text.message",
        { role: "user", text: "PARENT_PRIVATE_CONTEXT" },
      );

      const delegatedTask = kernel.submitTask({
        sessionId: ses1.id,
        title: "Delegated Check",
        goal: "Check service health",
        strategy: "supervisor",
        approvalMode: "never",
        approvalModeSource: "chat_override",
      });

      const ses2 = kernel.createSession({ activeAgentId: "chat-2" });
      const chat2Task = kernel.submitTask({
        sessionId: ses2.id,
        title: "Quick question",
        goal: "Ping",
        strategy: "react",
      });

      await kernel.waitForIdle();

      // Verify raw spawn / wait_for_join are NOT exposed to the model.
      expect(seenSupervisorTools.has("delegate")).toBe(true);
      expect(seenSupervisorTools.has("delegate_parallel")).toBe(true);
      expect(seenSupervisorTools.has("spawn")).toBe(false);
      expect(seenSupervisorTools.has("wait_for_join")).toBe(false);

      // Verify sync child from interactive parent is attended (unattended=false) and inherits approvalMode.
      const syncChild = kernel.store.listTasks({ parentTaskId: delegatedTask.id })[0]!;
      expect(syncChild.unattended).toBe(false);
      expect(syncChild.approvalMode).toBe("never");
      expect(syncChild.approvalModeSource).toBe("inherited");

      const finalDelegated = kernel.store.getTaskOrThrow(delegatedTask.id);
      expect(finalDelegated.status).toBe("completed");
      expect(finalDelegated.outcomeSummary).toContain("ERROR_RATE_0.1%");
      expect(childSawGoal).toContain("Check error rate");
      expect(childSawGoal).toContain("Read-only");
      expect(secondTurnRan).toBe(true);
      expect(kernel.store.getTaskOrThrow(chat2Task.id).status).toBe("completed");

      // 2. background_notify returns immediately, creates an unattended child, and notifies without extra parent turn
      const bgSes = kernel.createSession({ activeAgentId: "supervisor" });
      const bgParent = kernel.submitTask({
        sessionId: bgSes.id,
        title: "Background Notify",
        goal: "Start audit in background",
        strategy: "supervisor",
      });
      await kernel.waitForIdle();
      await kernel.outbox.flush();
      expect(kernel.store.getTaskOrThrow(bgParent.id).status).toBe("completed");
      expect(kernel.store.listRuns({ taskId: bgParent.id })).toHaveLength(1);
      const bgChild = kernel.store.listTasks({ parentTaskId: bgParent.id })[0]!;
      expect(bgChild.unattended).toBe(true);
      expect(notifications.length).toBeGreaterThanOrEqual(1);

      // 3. O-5a: Direct react vs delegated supervisor both record comparable RunMetrics
      const reactFinishEvt = kernel.store
        .listTaskEvents(chat2Task.id)
        .find((e) => e.eventType === "run.finished");
      const supFinishEvt = kernel.store
        .listTaskEvents(delegatedTask.id)
        .find(
          (e) =>
            e.eventType === "run.finished" &&
            (e.payload as { status?: string } | null)?.status === "completed",
        );
      const reactMetrics = (reactFinishEvt?.payload as { metrics?: RunMetrics })?.metrics;
      const supMetrics = (supFinishEvt?.payload as { metrics?: RunMetrics })?.metrics;
      expect(reactMetrics).toMatchObject({
        strategyId: "react",
        strategyVersion: "1",
        childTaskCount: 0,
      });
      expect(supMetrics).toMatchObject({
        strategyId: "supervisor",
        strategyVersion: "1",
        childTaskCount: 1,
      });
      expect(supMetrics!.toolCallCount).toBeGreaterThanOrEqual(2);
      expect(supMetrics!.tokens.totalTokens).toBeGreaterThan(0);
    } finally {
      await kernel.shutdown();
    }
  });

  it("Phase 3 Exit Test 3: member ask() survives restart and resumes once; cancelling root cascades to child and interaction", async () => {
    const dir = makeTemp();
    let memberAttempts = 0;

    const buildKernel = () => {
      const k = new NangoKernel({ dataDir: dir, maxConcurrentRuns: 1 });
      const exec = new BuiltinExecutor();
      const deps = {
        store: k.store,
        inbox: k.inbox,
        resolveTools: (
          agentId: string,
          ctx: {
            primitives: {
              ask: (spec: {
                kind: "question";
                title: string;
                payload: unknown;
                toolCallId?: string;
              }) => Promise<{ interactionId: string }>;
            };
          },
        ) =>
          agentId === "qa-member"
            ? {
                tools: {
                  ask: tool({
                    description: "Ask user a question",
                    inputSchema: z.object({
                      kind: z.literal("question"),
                      title: z.string(),
                      payload: z.unknown(),
                    }),
                    execute: async (input, opts) =>
                      ctx.primitives.ask({ ...input, toolCallId: opts.toolCallId }),
                  }),
                },
              }
            : { tools: {} },
        resolveDelegateTarget: (targetId: string) => ({
          agentId: targetId,
          executorKind: "builtin",
          strategy: "react" as const,
          approvalMode: null,
          approvalModeSource: null,
        }),
        resolveModel: (
          agentId: string,
          ctx: {
            resumeFromSleep?: boolean;
            resumeInteractions: Array<{ decision: unknown }>;
          },
        ) =>
          new MockLanguageModelV4({
            doStream: async () => {
              if (agentId === "supervisor") {
                if (!ctx.resumeFromSleep) {
                  return toolCallStream("tc_del_qa", "delegate", {
                    targetAgentId: "qa-member",
                    title: "QA check",
                    goal: "Inspect release candidate",
                    mode: "sync",
                  });
                }
                return textStream("Release readiness complete.");
              }
              if (agentId === "qa-member") {
                memberAttempts++;
                if (ctx.resumeInteractions.length === 0) {
                  return toolCallStream("tc_ask_rc", "ask", {
                    kind: "question",
                    title: "Which release candidate?",
                    payload: { options: ["rc1", "rc2"] },
                  });
                }
                return textStream("Inspected rc2: ready.");
              }
              return textStream("OK");
            },
          }),
      };
      exec.registerStrategy(createReactStrategy(deps));
      exec.registerStrategy(createSupervisorStrategy(deps));
      k.registerExecutor(exec);
      k.boot();
      return k;
    };

    // Part A: member asks -> restart daemon -> answer from another client -> resumes exactly once
    const k1 = buildKernel();
    const ses = k1.createSession({ activeAgentId: "supervisor" });
    const rootTask = k1.submitTask({
      sessionId: ses.id,
      title: "Release check",
      goal: "Assess release",
      strategy: "supervisor",
    });
    await k1.waitForIdle();
    const childA = k1.store.listTasks({ parentTaskId: rootTask.id })[0]!;
    expect(k1.store.getTaskOrThrow(rootTask.id).status).toBe("sleeping");
    expect(childA.status).toBe("waiting_interaction");
    const pendingIntId = k1.store.listInteractions({ taskId: childA.id, status: "pending" })[0]!.id;
    await k1.shutdown();

    // Restart fresh kernel instance (simulating daemon restart)
    const k2 = buildKernel();
    try {
      k2.resolveInteraction(pendingIntId, { answer: "rc2" });
      await k2.waitForIdle();
      expect(memberAttempts).toBe(2); // 1 initial + exactly 1 resume
      expect(k2.store.getTaskOrThrow(childA.id).status).toBe("completed");
      expect(k2.store.getTaskOrThrow(rootTask.id).status).toBe("completed");

      // Part B: cancelling root while member is waiting on ask() cascades to child & interaction
      const rootB = k2.submitTask({
        sessionId: ses.id,
        title: "Release check B",
        goal: "Assess release B",
        strategy: "supervisor",
      });
      await k2.waitForIdle();
      const childB = k2.store.listTasks({ parentTaskId: rootB.id })[0]!;
      expect(childB.status).toBe("waiting_interaction");
      const pendingIntB = k2.store.listInteractions({ taskId: childB.id, status: "pending" })[0]!;

      k2.cancelTask(rootB.id);
      expect(k2.store.getTaskOrThrow(rootB.id).status).toBe("cancelled");
      expect(k2.store.getTaskOrThrow(childB.id).status).toBe("cancelled");
      expect(k2.store.getInteraction(pendingIntB.id)?.status).toBe("cancelled");
      expect(() => k2.resolveInteraction(pendingIntB.id, { answer: "rc1" })).toThrow();
    } finally {
      await k2.shutdown();
    }
  });

  it("O-3a & Phase 3 Exit Test 2: validates DAG, dispatches ready waves, preserves agent context in synthesis, and fails parent when a member fails", async () => {
    // 1. DAG validation rejects unknown refs, duplicates, self-deps, and cycles.
    expect(() =>
      validatePlanDag([{ id: "s1", title: "A", status: "pending", dependsOn: ["missing"] }]),
    ).toThrow(/unknown dependency/);
    expect(() =>
      validatePlanDag([
        { id: "s1", title: "A", status: "pending", dependsOn: ["s2"] },
        { id: "s2", title: "B", status: "pending", dependsOn: ["s1"] },
      ]),
    ).toThrow(/Cyclic dependency/);
    expect(() =>
      validatePlanDag([
        { id: "s1", title: "A", status: "pending" },
        { id: "s1", title: "Dup", status: "pending" },
      ]),
    ).toThrow(/Duplicate plan step id/);

    // 2. Multi-wave happy path: s1 & s2 parallel -> s3 depends on [s1, s2] -> synthesis uses agent system prompt.
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const executionOrder: string[] = [];
    let synthesisSystemSeen = "";
    let synthesisPromptSeen = "";

    const exec = new BuiltinExecutor();
    const deps = {
      store: kernel.store,
      inbox: kernel.inbox,
      resolveDelegateTarget: (targetId: string) => ({
        agentId: targetId,
        executorKind: "builtin",
        strategy: "react" as const,
        approvalMode: null,
        approvalModeSource: null,
      }),
      resolveSystem: (agentId: string) =>
        agentId === "release-lead" ? "AGENT_CONTEXT_RELEASE_LEAD" : undefined,
      resolveModel: (
        agentId: string,
        ctx: { task: { title: string; parentTaskId: string | null }; resumeFromSleep?: boolean },
      ) =>
        new MockLanguageModelV4({
          doStream: async (opts) => {
            if (ctx.task.parentTaskId === null) {
              if (!ctx.resumeFromSleep) {
                if (ctx.task.title === "Unstructured Plan") {
                  return textStream("Just do step 1 then step 2 without calling submit_plan.");
                }
                const steps =
                  ctx.task.title === "Wave Happy"
                    ? [
                        { id: "s1", title: "Check DB" },
                        { id: "s2", title: "Check Logs" },
                        { id: "s3", title: "Final Diff", dependsOn: ["s1", "s2"] },
                      ]
                    : [
                        { id: "p1", title: "Pass Check" },
                        { id: "p2", title: "Fail Check" },
                        { id: "p3", title: "Blocked Deploy", dependsOn: ["p2"] },
                      ];
                return toolCallStream(`tc_plan_${ctx.task.title}`, "submit_plan", { steps });
              }
              const sysMsg = opts.prompt.find((m) => m.role === "system");
              synthesisSystemSeen = sysMsg ? JSON.stringify(sysMsg.content) : "";
              synthesisPromptSeen = JSON.stringify(opts.prompt);
              return textStream(
                ctx.task.title === "Wave Happy"
                  ? "ALL_WAVES_OK"
                  : "Report: p1 passed, p2 failed, p3 skipped.",
              );
            }
            executionOrder.push(ctx.task.title);
            if (ctx.task.title === "Fail Check") {
              throw new Error("readiness check boom");
            }
            if (ctx.task.title === "Final Diff") {
              expect(JSON.stringify(opts.prompt)).toContain("DB_OK");
              expect(JSON.stringify(opts.prompt)).toContain("LOGS_OK");
              return textStream("DIFF_CLEAN");
            }
            return textStream(ctx.task.title === "Check DB" ? "DB_OK" : "LOGS_OK");
          },
        }),
    };
    exec.registerStrategy(createReactStrategy(deps));
    exec.registerStrategy(createPlanExecuteStrategy(deps));
    kernel.registerExecutor(exec);
    kernel.boot();

    try {
      const ses = kernel.createSession({ activeAgentId: "release-lead" });
      const happy = kernel.submitTask({
        sessionId: ses.id,
        title: "Wave Happy",
        goal: "Run staged checks",
        strategy: "plan_execute",
      });
      await kernel.waitForIdle();
      const confirmHappy = kernel.store.listInteractions({
        taskId: happy.id,
        status: "pending",
      })[0]!;
      kernel.resolveInteraction(confirmHappy.id, { approved: true });
      await kernel.waitForIdle();

      const happyFinal = kernel.store.getTaskOrThrow(happy.id);
      expect(happyFinal.status).toBe("completed");
      expect(happyFinal.outcomeSummary).toBe("ALL_WAVES_OK");
      expect(executionOrder.indexOf("Final Diff")).toBe(2);
      expect(synthesisSystemSeen).toContain("AGENT_CONTEXT_RELEASE_LEAD");
      expect(synthesisPromptSeen).toContain("DIFF_CLEAN");

      // 3. Phase 3 Exit Test 2: parallel group with one failed member -> blocked downstream skipped,
      // synthesis reports the failure, and parent task is marked failed (NOT completed).
      const partial = kernel.submitTask({
        sessionId: ses.id,
        title: "Wave Partial Failure",
        goal: "Run checks with one failure",
        strategy: "plan_execute",
      });
      await kernel.waitForIdle();
      const confirmPartial = kernel.store.listInteractions({
        taskId: partial.id,
        status: "pending",
      })[0]!;
      kernel.resolveInteraction(confirmPartial.id, { approved: true });
      await kernel.waitForIdle();

      const partialFinal = kernel.store.getTaskOrThrow(partial.id);
      expect(partialFinal.status).toBe("failed");
      expect(partialFinal.outcomeSummary).toContain("p2 failed");
      expect(partialFinal.plan?.find((s) => s.id === "p1")?.status).toBe("done");
      expect(partialFinal.plan?.find((s) => s.id === "p2")?.status).toBe("failed");
      expect(partialFinal.plan?.find((s) => s.id === "p3")?.status).toBe("skipped");
      expect(partialFinal.plan?.find((s) => s.id === "p3")?.notes).toContain("p2");
      expect(executionOrder).not.toContain("Blocked Deploy");

      // 4. Plain-text response without submit_plan fails cleanly (no single-step regex fallback).
      const unstructured = kernel.submitTask({
        sessionId: ses.id,
        title: "Unstructured Plan",
        goal: "Plan without tool",
        strategy: "plan_execute",
      });
      await kernel.waitForIdle();
      const unstructuredAfter = kernel.store.getTaskOrThrow(unstructured.id);
      expect(unstructuredAfter.status).toBe("failed");
      expect(unstructuredAfter.error).toContain("submit_plan");
    } finally {
      await kernel.shutdown();
    }
  });
});
