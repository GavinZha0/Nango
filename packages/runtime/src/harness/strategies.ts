// Composable orchestration strategies over the 7 kernel primitives.
import type { InboxManager, KernelStore } from "@nango/kernel";
import type {
  OrchestrationStrategy,
  PlanStep,
  RunContext,
  StrategyResult,
  TaskRecord,
  ToolRiskLevel,
} from "@nango/shared";
import { isTerminalTaskStatus } from "@nango/shared";
import type { LanguageModel, ToolSet } from "ai";
import { tool } from "ai";
import { z } from "zod";
import type { ToolInvoker } from "../tools/invoker.js";
import { runAgentLoop } from "./agent-loop.js";
import type { ResolvedSubmissionTarget } from "./target-resolver.js";

const MAX_DELEGATION_DEPTH = 3;
const MAX_ACTIVE_CHILDREN_PER_ROOT = 8;
const MAX_DELEGATION_ROUNDS = 6;

const DelegationBriefSchema = z.object({
  targetAgentId: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().min(1),
  constraints: z.array(z.string()).optional(),
  expectedResult: z.string().optional(),
  evidenceRefs: z.array(z.string()).optional(),
  reason: z.string().optional(),
});

type DelegationBrief = z.infer<typeof DelegationBriefSchema>;

export interface ResolvedToolBundle {
  tools: ToolSet;
  writeTools?: Set<string>;
  toolRisks?: Map<string, ToolRiskLevel>;
}

export interface StrategyDeps {
  store: KernelStore;
  inbox: InboxManager;
  invoker?: ToolInvoker;
  resolveModel: (agentId: string, ctx: RunContext) => LanguageModel;
  resolveTools?: (
    agentId: string,
    ctx: RunContext,
    signal: AbortSignal,
  ) => ResolvedToolBundle | Promise<ResolvedToolBundle>;
  resolveSystem?: (agentId: string, ctx: RunContext) => string | undefined;
  resolveTurnContext?: (agentId: string, ctx: RunContext) => string | undefined;
  resolveLimits?: (
    agentId: string,
    ctx: RunContext,
  ) => { maxSteps?: number; maxConsecutiveToolErrors?: number } | undefined;
  resolveDelegateTarget?: (targetId: string) => ResolvedSubmissionTarget;
  resolveCallToolMeta?: (
    toolName: string,
  ) => { isWrite?: boolean; riskLevel?: ToolRiskLevel } | undefined;
  sanitizeToolOutput?: (toolName: string, output: unknown) => unknown;
  redactText?: (text: string) => string;
}

function getRootTaskAndDepth(
  store: KernelStore,
  taskId: string,
): { rootTaskId: string; depth: number } {
  let current = store.getTask(taskId);
  let depth = 0;
  let rootTaskId = taskId;
  while (current?.parentTaskId && depth < 32) {
    rootTaskId = current.parentTaskId;
    current = store.getTask(current.parentTaskId);
    depth++;
  }
  return { rootTaskId, depth };
}

function countActiveDescendants(store: KernelStore, rootTaskId: string): number {
  const queue: string[] = [rootTaskId];
  let active = 0;
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    const children = store.listTasks({ parentTaskId: parentId });
    for (const child of children) {
      if (!isTerminalTaskStatus(child.status)) active++;
      queue.push(child.id);
    }
  }
  return active;
}

// CONTRACT: Children receive only a structured brief (never parent transcript or credentials).
function formatBriefGoal(brief: DelegationBrief): string {
  const parts: string[] = [brief.goal];
  if (brief.constraints && brief.constraints.length > 0) {
    parts.push(`Constraints:\n${brief.constraints.map((c) => `- ${c}`).join("\n")}`);
  }
  if (brief.expectedResult) {
    parts.push(`Expected result: ${brief.expectedResult}`);
  }
  if (brief.evidenceRefs && brief.evidenceRefs.length > 0) {
    parts.push(`Evidence references: ${brief.evidenceRefs.join(", ")}`);
  }
  return parts.join("\n\n");
}

function formatChildOutcomesTurnContext(
  store: KernelStore,
  parentTaskId: string,
  groupId?: string,
): string | undefined {
  const allChildren = store.listTasks({ parentTaskId });
  const relevant: TaskRecord[] = groupId
    ? allChildren.filter((c) => c.joinGroupId === groupId)
    : allChildren.filter((c) => isTerminalTaskStatus(c.status));
  if (relevant.length === 0) return undefined;
  const lines = relevant.map((c) =>
    JSON.stringify({
      taskId: c.id,
      title: c.title,
      agentId: c.agentId,
      status: c.status,
      outcomeSummary: c.outcomeSummary,
      error: c.error,
    }),
  );
  return `## Delegated Subtask Outcomes\n${lines.join("\n")}`;
}

export function createReactStrategy(deps: StrategyDeps): OrchestrationStrategy {
  return {
    id: "react",
    version: "1",
    async execute(ctx, signal): Promise<StrategyResult> {
      const resolved = await deps.resolveTools?.(ctx.agentId, ctx, signal);
      const limits = deps.resolveLimits?.(ctx.agentId, ctx);
      const out = await runAgentLoop(
        ctx,
        {
          store: deps.store,
          inbox: deps.inbox,
          invoker: deps.invoker,
          model: deps.resolveModel(ctx.agentId, ctx),
          system: deps.resolveSystem?.(ctx.agentId, ctx),
          turnContext: deps.resolveTurnContext?.(ctx.agentId, ctx),
          tools: resolved?.tools,
          writeTools: resolved?.writeTools,
          toolRisks: resolved?.toolRisks,
          maxSteps: limits?.maxSteps,
          maxConsecutiveToolErrors: limits?.maxConsecutiveToolErrors,
          resolveCallToolMeta: deps.resolveCallToolMeta,
          sanitizeToolOutput: deps.sanitizeToolOutput,
          redactText: deps.redactText,
        },
        signal,
      );
      return {
        status: out.status,
        summary: out.text,
        error: out.error,
        errorDetail: out.errorDetail,
        usage: out.usage,
      };
    },
  };
}

export function createSupervisorStrategy(deps: StrategyDeps): OrchestrationStrategy {
  return {
    id: "supervisor",
    version: "1",
    async execute(ctx, signal): Promise<StrategyResult> {
      const resolved = await deps.resolveTools?.(ctx.agentId, ctx, signal);
      const limits = deps.resolveLimits?.(ctx.agentId, ctx);

      // Count prior delegation rounds persisted as distinct join groups / ungrouped children.
      const existingChildren = deps.store.listTasks({ parentTaskId: ctx.task.id });
      const seenGroups = new Set<string>();
      let delegationRounds = 0;
      for (const c of existingChildren) {
        if (c.joinGroupId) {
          if (!seenGroups.has(c.joinGroupId)) {
            seenGroups.add(c.joinGroupId);
            delegationRounds++;
          }
        } else {
          delegationRounds++;
        }
      }

      const validateAndResolve = (
        briefs: readonly DelegationBrief[],
      ):
        | { ok: true; targets: ResolvedSubmissionTarget[] }
        | { ok: false; error: { isError: true; status: "denied"; message: string } } => {
        if (briefs.length === 0) {
          return {
            ok: false,
            error: { isError: true, status: "denied", message: "At least one task is required" },
          };
        }
        const { rootTaskId, depth } = getRootTaskAndDepth(deps.store, ctx.task.id);
        if (depth >= MAX_DELEGATION_DEPTH) {
          return {
            ok: false,
            error: {
              isError: true,
              status: "denied",
              message: `Delegation depth limit reached (max ${MAX_DELEGATION_DEPTH})`,
            },
          };
        }
        if (delegationRounds >= MAX_DELEGATION_ROUNDS) {
          return {
            ok: false,
            error: {
              isError: true,
              status: "denied",
              message: `Delegation round limit reached (max ${MAX_DELEGATION_ROUNDS})`,
            },
          };
        }
        const activeCount = countActiveDescendants(deps.store, rootTaskId);
        if (activeCount + briefs.length > MAX_ACTIVE_CHILDREN_PER_ROOT) {
          return {
            ok: false,
            error: {
              isError: true,
              status: "denied",
              message: `Active child limit exceeded (${activeCount} active + ${briefs.length} > max ${MAX_ACTIVE_CHILDREN_PER_ROOT})`,
            },
          };
        }
        const targets: ResolvedSubmissionTarget[] = [];
        for (const brief of briefs) {
          if (brief.targetAgentId === ctx.agentId) {
            return {
              ok: false,
              error: {
                isError: true,
                status: "denied",
                message: `Self-delegation to '${ctx.agentId}' is not allowed`,
              },
            };
          }
          if (deps.resolveDelegateTarget) {
            try {
              targets.push(deps.resolveDelegateTarget(brief.targetAgentId));
            } catch (err) {
              return {
                ok: false,
                error: {
                  isError: true,
                  status: "denied",
                  message: err instanceof Error ? err.message : String(err),
                },
              };
            }
          } else {
            targets.push({
              agentId: brief.targetAgentId,
              executorKind: "builtin",
              strategy: "react",
              approvalMode: null,
              approvalModeSource: null,
            });
          }
        }
        return { ok: true, targets };
      };

      const orchTools: ToolSet = {
        ...(resolved?.tools ?? {}),
        delegate: tool({
          description:
            "Delegate a bounded brief to a specialist agent in sync, background_notify, or background_synthesis mode.",
          inputSchema: DelegationBriefSchema.extend({
            mode: z.enum(["sync", "background_notify", "background_synthesis"]).default("sync"),
          }),
          execute: async (input) => {
            const check = validateAndResolve([input]);
            if (!check.ok) return check.error;
            const target = check.targets[0]!;
            delegationRounds++;
            const briefPayload = {
              brief: {
                goal: input.goal,
                ...(input.constraints ? { constraints: input.constraints } : {}),
                ...(input.expectedResult ? { expectedResult: input.expectedResult } : {}),
                ...(input.evidenceRefs ? { evidenceRefs: input.evidenceRefs } : {}),
              },
              ...(input.reason ? { reason: input.reason } : {}),
              mode: input.mode,
            };

            if (input.mode === "background_notify") {
              const child = await ctx.primitives.spawn({
                title: input.title,
                goal: formatBriefGoal(input),
                agentId: target.agentId,
                executorKind: target.executorKind,
                strategy: target.strategy,
                deliveryMode: "notify",
                input: briefPayload,
              });
              return {
                taskId: child.id,
                targetAgentId: target.agentId,
                status: child.status,
                mode: "background_notify",
              };
            }

            // sync & background_synthesis: atomically spawn child + sleep parent (releasing slot).
            const [child] = await ctx.primitives.spawnBatch(
              [
                {
                  title: input.title,
                  goal: formatBriefGoal(input),
                  agentId: target.agentId,
                  executorKind: target.executorKind,
                  strategy: target.strategy,
                  input: briefPayload,
                },
              ],
              { waitForJoin: true, label: input.mode },
            );
            return {
              sleeping: true,
              taskId: child?.id,
              joinGroupId: child?.joinGroupId,
              targetAgentId: target.agentId,
              mode: input.mode,
            };
          },
        }),
        delegate_parallel: tool({
          description:
            "Delegate a bounded batch of independent briefs in parallel and wait for the exact group to finish.",
          inputSchema: z.object({
            tasks: z.array(DelegationBriefSchema).min(1).max(MAX_ACTIVE_CHILDREN_PER_ROOT),
            label: z.string().optional(),
          }),
          execute: async ({ tasks, label }) => {
            const check = validateAndResolve(tasks);
            if (!check.ok) return check.error;
            delegationRounds++;
            const children = await ctx.primitives.spawnBatch(
              tasks.map((t, idx) => {
                const target = check.targets[idx]!;
                return {
                  title: t.title,
                  goal: formatBriefGoal(t),
                  agentId: target.agentId,
                  executorKind: target.executorKind,
                  strategy: target.strategy,
                  input: {
                    brief: {
                      goal: t.goal,
                      ...(t.constraints ? { constraints: t.constraints } : {}),
                      ...(t.expectedResult ? { expectedResult: t.expectedResult } : {}),
                      ...(t.evidenceRefs ? { evidenceRefs: t.evidenceRefs } : {}),
                    },
                    ...(t.reason ? { reason: t.reason } : {}),
                    mode: "parallel",
                  },
                };
              }),
              { waitForJoin: true, label },
            );
            return {
              sleeping: true,
              joinGroupId: children[0]?.joinGroupId,
              taskIds: children.map((c) => c.id),
            };
          },
        }),
        spawn: tool({
          description: "Spawn a child task (background or joined group).",
          inputSchema: z.object({
            title: z.string(),
            goal: z.string(),
            agentId: z.string().optional(),
            joinGroupId: z.string().optional(),
            deliveryMode: z.enum(["notify", "continue", "join_all"]).optional(),
          }),
          execute: async (input) => ctx.primitives.spawn(input),
        }),
        handoff: tool({
          description: "Hand off the current session to another agent.",
          inputSchema: z.object({ targetAgentId: z.string(), summary: z.string() }),
          execute: async ({ targetAgentId, summary }) =>
            ctx.primitives.handoff(targetAgentId, summary),
        }),
        update_plan: tool({
          description: "Update the structured task plan shown on the board.",
          inputSchema: z.object({
            steps: z.array(
              z.object({
                id: z.string(),
                title: z.string(),
                status: z.enum(["pending", "running", "done", "failed", "skipped"]),
                agentId: z.string().optional(),
              }),
            ),
          }),
          execute: async ({ steps }) => {
            await ctx.primitives.updatePlan(steps);
            return { ok: true, count: steps.length };
          },
        }),
        ask: tool({
          description: "Suspend and ask the user for confirmation or input.",
          inputSchema: z.object({
            kind: z.enum(["approval", "question", "form", "plan_confirm"]),
            title: z.string(),
            payload: z.unknown(),
          }),
          execute: async (input, opts) =>
            ctx.primitives.ask({ ...input, toolCallId: opts.toolCallId }),
        }),
        wait_for_join: tool({
          description: "Sleep until all tasks in a join group finish.",
          inputSchema: z.object({ groupId: z.string() }),
          execute: async ({ groupId }) => {
            await ctx.primitives.waitFor({
              eventTypes: ["join_group.completed"],
              meta: { groupId },
            });
            return { sleeping: true, groupId };
          },
        }),
      };

      const wakeGroupId =
        ctx.wakeEvent?.eventType === "join_group.completed"
          ? String((ctx.wakeEvent.payload as { groupId?: string } | null)?.groupId ?? "") ||
            undefined
          : undefined;
      const childOutcomesCtx = ctx.resumeFromSleep
        ? formatChildOutcomesTurnContext(deps.store, ctx.task.id, wakeGroupId)
        : undefined;
      const baseTurnCtx = deps.resolveTurnContext?.(ctx.agentId, ctx);
      const turnContext = [baseTurnCtx, childOutcomesCtx].filter(Boolean).join("\n\n") || undefined;

      const out = await runAgentLoop(
        ctx,
        {
          store: deps.store,
          inbox: deps.inbox,
          invoker: deps.invoker,
          model: deps.resolveModel(ctx.agentId, ctx),
          system: deps.resolveSystem?.(ctx.agentId, ctx),
          turnContext,
          tools: orchTools,
          writeTools: resolved?.writeTools,
          toolRisks: resolved?.toolRisks,
          maxSteps: limits?.maxSteps,
          maxConsecutiveToolErrors: limits?.maxConsecutiveToolErrors,
          resolveCallToolMeta: deps.resolveCallToolMeta,
          sanitizeToolOutput: deps.sanitizeToolOutput,
          redactText: deps.redactText,
        },
        signal,
      );
      return {
        status: out.status,
        summary: out.text,
        error: out.error,
        errorDetail: out.errorDetail,
        usage: out.usage,
      };
    },
  };
}

// Plan-Execute: plan -> optional confirm -> parallel spawn(join_all) -> sleep -> synthesize on single wake.
export function createPlanExecuteStrategy(deps: StrategyDeps): OrchestrationStrategy {
  return {
    id: "plan_execute",
    version: "1",
    async execute(ctx, signal): Promise<StrategyResult> {
      const task = deps.store.getTaskOrThrow(ctx.task.id);

      const unread = deps.store.listInbox({ sessionId: ctx.sessionId, status: "unread" });
      const joinEvent = unread.find((i) => i.eventType === "join_group.completed");
      const existingChildren = deps.store.listTasks({ parentTaskId: task.id });
      const allChildrenDone =
        existingChildren.length > 0 &&
        existingChildren.every((c) => isTerminalTaskStatus(c.status));
      if (joinEvent || allChildrenDone) {
        const childById = new Map(existingChildren.map((c) => [c.id, c]));
        const currentPlan =
          task.plan?.map((s) => {
            const child = s.taskId ? childById.get(s.taskId) : undefined;
            if (!child) return s;
            const status: PlanStep["status"] =
              child.status === "completed"
                ? "done"
                : child.status === "failed"
                  ? "failed"
                  : child.status === "cancelled"
                    ? "skipped"
                    : s.status;
            return { ...s, status };
          }) ?? null;
        if (currentPlan) await ctx.primitives.updatePlan(currentPlan);
        const out = await runAgentLoop(
          ctx,
          {
            store: deps.store,
            inbox: deps.inbox,
            model: deps.resolveModel(ctx.agentId, ctx),
            system: "Synthesize the completed subtask results into a concise final report.",
          },
          signal,
        );
        return {
          status: out.status,
          summary: out.text,
          error: out.error,
          errorDetail: out.errorDetail,
          usage: out.usage,
        };
      }

      const planConfirm = ctx.resumeInteractions.find((r) => r.kind === "plan_confirm");
      if (planConfirm) {
        const decision = planConfirm.decision as { approved?: boolean; feedback?: string } | null;
        const approved = decision?.approved === true;
        const feedback = typeof decision?.feedback === "string" ? decision.feedback.trim() : "";
        deps.store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "interaction.resolved", {
          interactionId: planConfirm.id,
          approved,
          decision: planConfirm.decision,
        });
        if (!approved) {
          const priorPlans = deps.store
            .listInteractions({ taskId: task.id })
            .filter((i) => i.kind === "plan_confirm").length;
          if (feedback && priorPlans <= 3) {
            deps.store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "text.message", {
              role: "user",
              text: `Revise the plan based on user feedback: ${feedback}`,
            });
            // Fall through to Phase 1 to generate a revised plan.
          } else {
            return { status: "cancelled", error: "plan_rejected" };
          }
        }
        if (approved) {
          const plan = task.plan ?? [];
          // K-4: Commit children, kernel-issued joinGroupId, and parent waitFor in one transaction.
          const children = await ctx.primitives.spawnBatch(
            plan.map((step) => ({
              title: step.title,
              goal: `Execute plan step: ${step.title}`,
              agentId: step.agentId,
              strategy: "react" as const,
            })),
            { waitForJoin: true },
          );
          const updated: PlanStep[] = plan.map((step, idx) => ({
            ...step,
            status: "running",
            taskId: children[idx]?.id,
          }));
          await ctx.primitives.updatePlan(updated);
          return { status: "sleeping" };
        }
      }

      const planOut = await runAgentLoop(
        planConfirm ? { ...ctx, resumeInteractions: [] } : ctx,
        {
          store: deps.store,
          inbox: deps.inbox,
          invoker: deps.invoker,
          model: deps.resolveModel(ctx.agentId, ctx),
          system:
            'Respond with a JSON array of plan steps: [{"id":"s1","title":"...","status":"pending"}].',
          maxSteps: 2,
          summarizeOnMaxSteps: false,
        },
        signal,
      );
      if (planOut.status !== "completed") {
        return {
          status: planOut.status,
          error: planOut.error,
          errorDetail: planOut.errorDetail,
          usage: planOut.usage,
        };
      }

      const steps = parsePlanSteps(planOut.text);
      await ctx.primitives.updatePlan(steps);
      await ctx.primitives.ask({
        kind: "plan_confirm",
        title: `Confirm plan (${steps.length} steps)`,
        payload: { steps },
      });
      return { status: "waiting" };
    },
  };
}

function parsePlanSteps(text: string): PlanStep[] {
  const match = text.match(/\[[\s\S]*\]/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]) as Array<{
        id?: string;
        title?: string;
        agentId?: string;
      }>;
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((s, idx) => ({
          id: s.id ?? `s${idx + 1}`,
          title: s.title ?? `Step ${idx + 1}`,
          status: "pending",
          ...(s.agentId ? { agentId: s.agentId } : {}),
        }));
      }
    } catch {
      // Fallback to single-step plan below.
    }
  }
  return [{ id: "s1", title: text.slice(0, 120) || "Execute task", status: "pending" }];
}
