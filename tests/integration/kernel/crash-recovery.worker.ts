// Standalone child-process worker for kernel crash/restart integration tests.
// Protocol: JSON lines over stdin/stdout.
import { createInterface } from "node:readline";
import { NangoKernel } from "../../../packages/kernel/src/index.js";
import {
  BuiltinExecutor,
  createPlanExecuteStrategy,
  createReactStrategy,
  createSupervisorStrategy,
  type DelegatingStrategyDeps,
} from "../../../packages/runtime/src/index.js";
import {
  simulateReadableStream,
  tool,
} from "../../../packages/runtime/node_modules/ai/dist/index.js";
import { MockLanguageModelV4 } from "../../../packages/runtime/node_modules/ai/dist/test/index.js";
import { z } from "../../../packages/runtime/node_modules/zod/index.js";

const dataDir = process.argv[2];
if (!dataDir) throw new Error("Missing dataDir argv[2]");

const phase = process.env.NANGO_WORKER_PHASE ?? "1";
const desktopNotifications: unknown[] = [];
const publishReportCalls: string[] = [];

const makeUsage = (i = 10, o = 5) => ({
  inputTokens: { total: i, noCache: i, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: o, text: o, reasoning: 0 },
});

const textStream = (text: string) =>
  simulateReadableStream({
    chunks: [
      { type: "text-start" as const, id: "t1" },
      { type: "text-delta" as const, id: "t1", delta: text },
      { type: "text-end" as const, id: "t1" },
      {
        type: "finish" as const,
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: makeUsage(),
      },
    ],
  });

const toolCallStream = (toolCallId: string, toolName: string, input: unknown) =>
  simulateReadableStream({
    chunks: [
      {
        type: "tool-call" as const,
        toolCallId,
        toolName,
        input: JSON.stringify(input),
      },
      {
        type: "finish" as const,
        finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
        usage: makeUsage(),
      },
    ],
  });

const kernel = new NangoKernel({ dataDir, maxConcurrentRuns: 4 });

kernel.registerDeliveryChannel({
  id: "desktop",
  async send(item) {
    desktopNotifications.push({ taskId: item.taskId, payload: item.payload });
  },
});

const sendMsg = (msg: unknown) => {
  process.stdout.write(JSON.stringify(msg) + "\n");
};

const writeTool = tool({
  description: "Dangerous write operation requiring approval",
  inputSchema: z.object({ dataset: z.string() }),
  execute: async ({ dataset }) => {
    publishReportCalls.push(dataset);
    return { written: true, dataset };
  },
});

const slowTool = tool({
  description: "Slow read tool that hangs so parent test can SIGKILL mid-flight",
  inputSchema: z.object({ dataset: z.string() }),
  execute: async ({ dataset }) => {
    sendMsg({ event: "slow_tool_started", dataset });
    if (phase === "1") {
      await new Promise(() => {}); // Never resolves in phase 1 -> killed with SIGKILL!
    }
    return { analyzed: true, dataset };
  },
});

let childBRunCount = 0;

const deps: DelegatingStrategyDeps = {
  store: kernel.store,
  inbox: kernel.inbox,
  resolveDelegateTarget: (targetId) => ({
    agentId: targetId,
    executorKind: "builtin",
    strategy: "react",
    approvalMode: null,
    approvalModeSource: null,
  }),
  resolveTools: (agentId) => {
    if (agentId === "data-worker") {
      return {
        tools: { publish_report: writeTool, slow_scan: slowTool },
        writeTools: new Set(["publish_report"]),
      };
    }
    return { tools: {} as Record<string, typeof writeTool>, writeTools: new Set<string>() };
  },
  resolveModel: (agentId, ctx) =>
    new MockLanguageModelV4({
      doStream: async ({ prompt }: { prompt: unknown }) => {
        const promptText = JSON.stringify(prompt);

        // Steering test
        if (ctx.task.title === "SteeringCheck") {
          if (!promptText.includes("SWITCH_TO_SUMMARY")) {
            kernel.enqueueSteering(
              ctx.sessionId,
              "SWITCH_TO_SUMMARY: stop analyzing and output STEERED_OK",
            );
            return { stream: toolCallStream("tc_steer", "slow_scan", { dataset: "S" }) };
          }
          return { stream: textStream("STEERED_OK") };
        }

        // Supervisor handoff specialist target
        if (agentId === "sql-expert") {
          return { stream: textStream("HANDOFF_TO_SQL_EXPERT_OK") };
        }

        // Plan-Execute Supervisor phases
        if (ctx.task.strategy === "plan_execute") {
          if (ctx.resumeFromSleep) {
            sendMsg({ event: "supervisor_synthesized" });
            return { stream: textStream("FINAL_REPORT: A, B, C analyzed successfully.") };
          }
          return {
            stream: toolCallStream("tc_submit_plan", "submit_plan", {
              steps: [
                { id: "s1", title: "Analyze A", agentId: "data-worker" },
                { id: "s2", title: "Analyze B", agentId: "data-worker" },
                { id: "s3", title: "Analyze C", agentId: "data-worker" },
              ],
            }),
          };
        }

        // Child A: completes immediately
        if (ctx.task.title === "Analyze A") {
          return { stream: textStream("Dataset A OK") };
        }

        // Child B: hits high-risk write tool -> suspends in waiting_interaction
        if (ctx.task.title === "Analyze B") {
          childBRunCount++;
          if (ctx.resumeInteractions.length > 0) {
            return { stream: textStream("Dataset B approved and published") };
          }
          if (childBRunCount === 1) {
            return { stream: toolCallStream("tc_write_B", "publish_report", { dataset: "B" }) };
          }
          return { stream: textStream("Dataset B done") };
        }

        // Child C: hangs in phase 1 (to be killed mid-flight with SIGKILL); completes on retry in phase 2
        if (ctx.task.title === "Analyze C") {
          if (phase === "1") {
            return { stream: toolCallStream("tc_slow_C", "slow_scan", { dataset: "C" }) };
          }
          return { stream: textStream("Dataset C retried and OK") };
        }

        // Supervisor handoff check
        if (ctx.task.title === "SQLQuestion") {
          const hasHandoff = kernel.store
            .listTaskEvents(ctx.task.id)
            .some((e) => e.eventType === "handoff.completed");
          if (!hasHandoff) {
            return {
              stream: toolCallStream("tc_handoff_sql", "handoff", {
                targetAgentId: "sql-expert",
                summary: "Routed SQL query to specialist",
              }),
            };
          }
          return { stream: textStream("HANDOFF_TO_SQL_EXPERT_OK") };
        }

        return { stream: textStream("OK") };
      },
    }),
};

const exec = new BuiltinExecutor();
exec.registerStrategy(createReactStrategy(deps));
exec.registerStrategy(createSupervisorStrategy(deps));
exec.registerStrategy(createPlanExecuteStrategy(deps));
kernel.registerExecutor(exec);

const recovery = kernel.boot();
sendMsg({ event: "booted", recovery });

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const cmd = JSON.parse(line) as { id: string; op: string; payload?: Record<string, unknown> };
  try {
    if (cmd.op === "submit_plan") {
      const ses = kernel.createSession({ activeAgentId: "supervisor" });
      const task = kernel.submitTask({
        sessionId: ses.id,
        title: "Analyze A, B, C",
        goal: "Analyze datasets A, B, C and write final report",
        strategy: "plan_execute",
        unattended: true,
      });
      await kernel.waitForIdle();
      sendMsg({
        id: cmd.id,
        ok: true,
        sessionId: ses.id,
        taskId: task.id,
        board: kernel.getTaskBoard(),
      });
    } else if (cmd.op === "approve_plan") {
      const pending = kernel.store
        .listInteractions({ status: "pending" })
        .find((i) => i.kind === "plan_confirm");
      if (!pending) throw new Error("No pending plan_confirm interaction");
      kernel.resolveInteraction(pending.id, { approved: true });
      // Return once child tasks are spawned and child B is waiting for approval.
      const waitUntil = Date.now() + 5000;
      while (Date.now() < waitUntil) {
        const ints = kernel.store.listInteractions({ status: "pending" });
        if (ints.some((i) => i.kind === "approval")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      sendMsg({ id: cmd.id, ok: true, board: kernel.getTaskBoard() });
    } else if (cmd.op === "approve_and_retry_all") {
      const pending = kernel.store.listInteractions({ status: "pending" });
      for (const p of pending) {
        kernel.resolveInteraction(p.id, { approved: true });
      }
      const crashed = kernel.store.listTasks({ status: "failed" });
      for (const t of crashed) {
        kernel.retryTask(t.id);
      }
      await kernel.waitForIdle();
      sendMsg({
        id: cmd.id,
        ok: true,
        board: kernel.getTaskBoard(),
        notifications: desktopNotifications,
        publishReportCalls,
        inbox: kernel.store.listInbox().filter((i) => i.eventType === "join_group.completed"),
      });
    } else if (cmd.op === "supervisor_handoff") {
      const ses = kernel.createSession({ activeAgentId: "supervisor" });
      const task = kernel.submitTask({
        sessionId: ses.id,
        title: "SQLQuestion",
        goal: "Write an index for users table",
        strategy: "supervisor",
      });
      await kernel.waitForIdle();
      sendMsg({
        id: cmd.id,
        ok: true,
        session: kernel.store.getSessionOrThrow(ses.id),
        task: kernel.store.getTaskOrThrow(task.id),
      });
    } else if (cmd.op === "steering_check") {
      const ses = kernel.createSession({ activeAgentId: "data-worker" });
      const task = kernel.submitTask({
        sessionId: ses.id,
        title: "SteeringCheck",
        goal: "Scan dataset S",
        strategy: "react",
      });
      await kernel.waitForIdle();
      sendMsg({ id: cmd.id, ok: true, task: kernel.store.getTaskOrThrow(task.id) });
    } else if (cmd.op === "shutdown") {
      await kernel.shutdown();
      sendMsg({ id: cmd.id, ok: true });
      process.exit(0);
    }
  } catch (err) {
    sendMsg({ id: cmd.id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});
