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
import { NangoError, isTerminalTaskStatus, toolError, type ToolOutcome } from "@nango/shared";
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
  untrustedTools?: Set<string>;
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
  resolveSystem?: (
    agentId: string,
    ctx: RunContext,
    mountedTools?: ReadonlySet<string>,
  ) => string | undefined;
  resolveTurnContext?: (
    agentId: string,
    ctx: RunContext,
    mountedTools?: ReadonlySet<string>,
  ) => string | undefined;
  resolveLimits?: (
    agentId: string,
    ctx: RunContext,
  ) =>
    | { maxSteps?: number; maxConsecutiveToolErrors?: number; contextWindowTokens?: number }
    | undefined;
  resolveDeniedTools?: (agentId: string) => readonly string[] | undefined;
  resolveDelegateTarget?: (targetId: string) => ResolvedSubmissionTarget;
  resolveCallToolMeta?: (
    toolName: string,
  ) => { isWrite?: boolean; riskLevel?: ToolRiskLevel } | undefined;
  sanitizeToolOutput?: (toolName: string, output: unknown) => unknown;
  redactText?: (text: string, meta?: { runId?: string; stepNo?: number }) => string;
  getRedactHoldBack?: () => number;
}

export type DelegatingStrategyDeps = StrategyDeps & {
  resolveDelegateTarget: (targetId: string) => ResolvedSubmissionTarget;
};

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

export interface DelegationBudgetResult {
  ok: boolean;
  allowedCount: number;
  reason?: string;
}

export function checkDelegationBudget(
  store: KernelStore,
  parentTaskId: string,
  requestedCount: number,
): DelegationBudgetResult {
  const { rootTaskId, depth } = getRootTaskAndDepth(store, parentTaskId);
  if (depth >= MAX_DELEGATION_DEPTH) {
    return {
      ok: false,
      allowedCount: 0,
      reason: `Delegation depth limit reached (max ${MAX_DELEGATION_DEPTH})`,
    };
  }
  const activeCount = countActiveDescendants(store, rootTaskId);
  const remaining = Math.max(0, MAX_ACTIVE_CHILDREN_PER_ROOT - activeCount);
  if (requestedCount > remaining) {
    return {
      ok: false,
      allowedCount: remaining,
      reason: `Active child limit exceeded (${activeCount} active + ${requestedCount} > max ${MAX_ACTIVE_CHILDREN_PER_ROOT})`,
    };
  }
  return { ok: true, allowedCount: requestedCount };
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

// Single source of truth for strategy-injected tool names (used by both execution and prompt preview).
export function resolveStrategyToolNames(
  strategy: string,
  opts: { unattended: boolean; isAsyncChild?: boolean; deniedTools?: readonly string[] },
): string[] {
  const denied = new Set(opts.deniedTools ?? []);
  const names: string[] = [];
  if (strategy === "supervisor") {
    names.push("delegate", "delegate_parallel", "handoff", "update_plan");
  } else if (strategy === "plan_execute") {
    names.push("submit_plan");
  }
  if ((!opts.unattended || opts.isAsyncChild) && !denied.has("ask")) {
    names.push("ask");
  }
  if (!opts.unattended && !denied.has("suggest_replies")) {
    names.push("suggest_replies");
  }
  return names;
}

export function buildHumanInteractionTools(
  ctx: RunContext,
  store: KernelStore,
  deniedTools?: readonly string[],
): ToolSet {
  const denied = new Set(deniedTools ?? []);
  const isAsyncChild = ctx.task.parentTaskId !== null && ctx.task.deliveryMode === "notify";
  const allowAsk = (!ctx.unattended || isAsyncChild) && !denied.has("ask");
  const allowSuggest = !ctx.unattended && !denied.has("suggest_replies");
  const tools: ToolSet = {};

  if (allowAsk) {
    tools.ask = tool({
      description:
        "Suspend the current task and wait for the user's answer when the task genuinely cannot continue without it. Use kind='choice' to present structured options or kind='question' for free-text input. For optional next-step suggestions at the end of a reply, use suggest_replies instead.",
      inputSchema: z.object({
        kind: z.enum(["choice", "question"]),
        question: z.string().min(1).describe("The question or prompt to show the user"),
        title: z.string().optional().describe("Short card title (defaults to the question)"),
        options: z
          .array(
            z.object({
              label: z.string().min(1),
              value: z.string().optional(),
              description: z.string().optional(),
            }),
          )
          .optional()
          .describe("Selectable options (required when kind='choice')"),
        multiple: z.boolean().optional().describe("Allow selecting multiple options (choice only)"),
        allowOther: z
          .boolean()
          .optional()
          .describe("Allow a custom free-text 'Other' option (choice only)"),
        placeholder: z.string().optional().describe("Input placeholder text (question only)"),
      }),
      execute: async (input, opts) => {
        if (input.kind === "choice" && (!input.options || input.options.length === 0)) {
          return toolError("INVALID_ARGUMENT", "ask(kind='choice') requires at least one option.", {
            hint: "Pass a non-empty options array with { label, value?, description? } entries, or use kind='question'.",
          });
        }
        const title = input.title?.trim() || input.question.trim().slice(0, 60);
        const payload =
          input.kind === "choice"
            ? {
                question: input.question,
                options: input.options!,
                ...(input.multiple !== undefined ? { multiple: input.multiple } : {}),
                ...(input.allowOther !== undefined ? { allowOther: input.allowOther } : {}),
              }
            : {
                question: input.question,
                ...(input.placeholder ? { placeholder: input.placeholder } : {}),
              };
        return ctx.primitives.ask({
          kind: input.kind,
          title,
          payload,
          toolCallId: opts.toolCallId,
        });
      },
    });
  }

  if (allowSuggest) {
    tools.suggest_replies = tool({
      description:
        "Offer clickable follow-up reply suggestions under your final message without suspending the conversation. The user can click a chip or ignore them and type anything else.",
      inputSchema: z.object({
        options: z
          .array(
            z.object({
              label: z.string().min(1),
              value: z.string().optional(),
            }),
          )
          .min(1)
          .max(8),
        multiple: z.boolean().optional(),
      }),
      execute: async ({ options, multiple }) => {
        const payload = {
          options,
          ...(multiple !== undefined ? { multiple } : {}),
        };
        const evt = store.appendRunEvent(
          ctx.run.id,
          ctx.run.stepCursor + 1,
          "ui.suggestions",
          payload,
        );
        ctx.emit({
          type: "ui.suggestions",
          runId: ctx.run.id,
          taskId: ctx.task.id,
          sessionId: ctx.sessionId,
          userId: ctx.userId,
          stepNo: evt.stepNo,
          seq: evt.seq,
          timestamp: evt.createdAt,
          payload,
        });
        return { offered: options.length };
      },
    });
  }

  return tools;
}

export function createReactStrategy(deps: StrategyDeps): OrchestrationStrategy {
  return {
    id: "react",
    version: "1",
    async execute(ctx, signal): Promise<StrategyResult> {
      const resolved = await deps.resolveTools?.(ctx.agentId, ctx, signal);
      const limits = deps.resolveLimits?.(ctx.agentId, ctx);
      const interactionTools = buildHumanInteractionTools(
        ctx,
        deps.store,
        deps.resolveDeniedTools?.(ctx.agentId),
      );
      const mergedTools: ToolSet = { ...(resolved?.tools ?? {}), ...interactionTools };
      const mountedTools = new Set<string>(Object.keys(mergedTools));
      const out = await runAgentLoop(
        ctx,
        {
          store: deps.store,
          inbox: deps.inbox,
          invoker: deps.invoker,
          model: deps.resolveModel(ctx.agentId, ctx),
          system: deps.resolveSystem?.(ctx.agentId, ctx, mountedTools),
          turnContext: deps.resolveTurnContext?.(ctx.agentId, ctx, mountedTools),
          tools: Object.keys(mergedTools).length > 0 ? mergedTools : undefined,
          writeTools: resolved?.writeTools,
          toolRisks: resolved?.toolRisks,
          untrustedTools: resolved?.untrustedTools,
          maxSteps: limits?.maxSteps,
          maxConsecutiveToolErrors: limits?.maxConsecutiveToolErrors,
          contextWindowTokens: limits?.contextWindowTokens,
          resolveCallToolMeta: deps.resolveCallToolMeta,
          sanitizeToolOutput: deps.sanitizeToolOutput,
          redactText: deps.redactText,
          getRedactHoldBack: deps.getRedactHoldBack,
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

export function createSupervisorStrategy(deps: DelegatingStrategyDeps): OrchestrationStrategy {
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
        | { ok: false; error: Extract<ToolOutcome, { ok: false }> } => {
        if (briefs.length === 0) {
          return {
            ok: false,
            error: toolError("INVALID_ARGUMENT", "At least one task is required"),
          };
        }
        if (delegationRounds >= MAX_DELEGATION_ROUNDS) {
          return {
            ok: false,
            error: toolError(
              "POLICY_DENIED",
              `Delegation round limit reached (max ${MAX_DELEGATION_ROUNDS})`,
            ),
          };
        }
        const budget = checkDelegationBudget(deps.store, ctx.task.id, briefs.length);
        if (!budget.ok) {
          return {
            ok: false,
            error: toolError("POLICY_DENIED", budget.reason ?? "Delegation budget exceeded"),
          };
        }
        const targets: ResolvedSubmissionTarget[] = [];
        for (const brief of briefs) {
          if (brief.targetAgentId === ctx.agentId) {
            return {
              ok: false,
              error: toolError(
                "POLICY_DENIED",
                `Self-delegation to '${ctx.agentId}' is not allowed`,
              ),
            };
          }
          try {
            targets.push(deps.resolveDelegateTarget(brief.targetAgentId));
          } catch (err) {
            return {
              ok: false,
              error: toolError("NOT_FOUND", err instanceof Error ? err.message : String(err)),
            };
          }
        }
        return { ok: true, targets };
      };

      const orchTools: ToolSet = {
        ...(resolved?.tools ?? {}),
        delegate: tool({
          description:
            "Delegate a bounded brief to a specialist agent. Use mode='sync' (default) when you need the result to continue (parent sleeps without holding a slot and resumes to synthesize), or mode='async' for long-running background work where the user is notified on completion.",
          inputSchema: DelegationBriefSchema.extend({
            mode: z.enum(["sync", "async"]).default("sync"),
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

            if (input.mode === "async") {
              const child = await ctx.primitives.spawn({
                title: input.title,
                goal: formatBriefGoal(input),
                agentId: target.agentId,
                executorKind: target.executorKind,
                strategy: target.strategy,
                deliveryMode: "notify",
                unattended: true,
                input: briefPayload,
              });
              return {
                taskId: child.id,
                targetAgentId: target.agentId,
                status: child.status,
                mode: "async",
              };
            }

            // sync: atomically spawn child + sleep parent (releasing slot).
            // Interactive sync children stay attended (unattended: false) so they can inherit
            // chat-level approval overrides; unattended/scheduled parents keep unattended: true.
            const [child] = await ctx.primitives.spawnBatch(
              [
                {
                  title: input.title,
                  goal: formatBriefGoal(input),
                  agentId: target.agentId,
                  executorKind: target.executorKind,
                  strategy: target.strategy,
                  unattended: ctx.unattended,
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
                  unattended: ctx.unattended,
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
        handoff: tool({
          description:
            "Transfer the rest of this conversation to another agent; use delegate to get work done while you stay the contact.",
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
            return { count: steps.length };
          },
        }),
        ...buildHumanInteractionTools(ctx, deps.store, deps.resolveDeniedTools?.(ctx.agentId)),
      };

      const wakeGroupId =
        ctx.wakeEvent?.eventType === "join_group.completed"
          ? String((ctx.wakeEvent.payload as { joinGroupId?: string } | null)?.joinGroupId ?? "") ||
            undefined
          : undefined;
      const childOutcomesCtx = ctx.resumeFromSleep
        ? formatChildOutcomesTurnContext(deps.store, ctx.task.id, wakeGroupId)
        : undefined;
      const mountedTools = new Set<string>(Object.keys(orchTools));
      const baseTurnCtx = deps.resolveTurnContext?.(ctx.agentId, ctx, mountedTools);
      const turnContext = [baseTurnCtx, childOutcomesCtx].filter(Boolean).join("\n\n") || undefined;

      const out = await runAgentLoop(
        ctx,
        {
          store: deps.store,
          inbox: deps.inbox,
          invoker: deps.invoker,
          model: deps.resolveModel(ctx.agentId, ctx),
          system: deps.resolveSystem?.(ctx.agentId, ctx, mountedTools),
          turnContext,
          tools: orchTools,
          writeTools: resolved?.writeTools,
          toolRisks: resolved?.toolRisks,
          untrustedTools: resolved?.untrustedTools,
          maxSteps: limits?.maxSteps,
          maxConsecutiveToolErrors: limits?.maxConsecutiveToolErrors,
          contextWindowTokens: limits?.contextWindowTokens,
          resolveCallToolMeta: deps.resolveCallToolMeta,
          sanitizeToolOutput: deps.sanitizeToolOutput,
          redactText: deps.redactText,
          getRedactHoldBack: deps.getRedactHoldBack,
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

export function validatePlanDag(steps: readonly PlanStep[]): void {
  if (steps.length === 0) {
    throw new NangoError("INVALID_STATE", "Plan must contain at least one step");
  }
  const ids = new Set<string>();
  for (const s of steps) {
    if (!s.id.trim()) {
      throw new NangoError("INVALID_STATE", "Every plan step must have a non-empty id");
    }
    if (ids.has(s.id)) {
      throw new NangoError("INVALID_STATE", `Duplicate plan step id: '${s.id}'`);
    }
    ids.add(s.id);
  }
  const byId = new Map(steps.map((s) => [s.id, s]));
  for (const s of steps) {
    for (const dep of s.dependsOn ?? []) {
      if (dep === s.id) {
        throw new NangoError("INVALID_STATE", `Plan step '${s.id}' cannot depend on itself`);
      }
      if (!byId.has(dep)) {
        throw new NangoError(
          "INVALID_STATE",
          `Plan step '${s.id}' references unknown dependency '${dep}'`,
        );
      }
    }
  }
  // 3-color DFS cycle detection (0 = unvisited, 1 = visiting, 2 = visited).
  const state = new Map<string, number>();
  const visit = (id: string): void => {
    const cur = state.get(id) ?? 0;
    if (cur === 1) {
      throw new NangoError("INVALID_STATE", `Cyclic dependency detected involving step '${id}'`);
    }
    if (cur === 2) return;
    state.set(id, 1);
    const step = byId.get(id);
    for (const dep of step?.dependsOn ?? []) visit(dep);
    state.set(id, 2);
  };
  for (const s of steps) visit(s.id);
}

const PlanStepInputSchema = z.object({
  id: z.string().trim().min(1),
  title: z.string().trim().min(1),
  goal: z.string().trim().min(1).optional(),
  agentId: z.string().trim().min(1).optional(),
  dependsOn: z.array(z.string().trim().min(1)).optional(),
});

const SubmitPlanInputSchema = z.object({
  steps: z.array(PlanStepInputSchema).min(1),
});

// Plan-Execute: structured plan tool -> DAG validation -> confirm -> ready-wave dispatch -> synthesis.
export function createPlanExecuteStrategy(deps: DelegatingStrategyDeps): OrchestrationStrategy {
  return {
    id: "plan_execute",
    version: "1",
    async execute(ctx, signal): Promise<StrategyResult> {
      const task = deps.store.getTaskOrThrow(ctx.task.id);

      const reconcileAndAdvance = async (
        initialPlan: PlanStep[],
      ): Promise<{ action: "sleep" } | { action: "synthesize"; plan: PlanStep[] }> => {
        const existingChildren = deps.store.listTasks({ parentTaskId: task.id });
        const childById = new Map(existingChildren.map((c) => [c.id, c]));

        // 1. Reconcile running/dispatched steps against persisted child task tree.
        const plan: PlanStep[] = initialPlan.map((s) => {
          const child = s.taskId ? childById.get(s.taskId) : undefined;
          if (!child) {
            if (s.status === "running") {
              return {
                ...s,
                status: "failed",
                notes: s.notes ?? "Child task record missing during plan reconciliation",
              };
            }
            return { ...s };
          }
          const status: PlanStep["status"] =
            child.status === "completed"
              ? "done"
              : child.status === "failed"
                ? "failed"
                : child.status === "cancelled"
                  ? "skipped"
                  : s.status;
          return {
            ...s,
            status,
            ...(child.error && !s.notes ? { notes: child.error } : {}),
          };
        });

        // 2. Propagate failed/skipped upstream dependencies to blocked pending steps.
        let propagated = true;
        while (propagated) {
          propagated = false;
          const byId = new Map(plan.map((s) => [s.id, s]));
          for (const s of plan) {
            if (s.status !== "pending") continue;
            const blockedBy = (s.dependsOn ?? []).find((depId) => {
              const dep = byId.get(depId);
              return dep && (dep.status === "failed" || dep.status === "skipped");
            });
            if (blockedBy) {
              s.status = "skipped";
              s.notes = `Blocked by failed/skipped dependency '${blockedBy}'`;
              propagated = true;
            }
          }
        }

        // 3. Dispatch all pending steps whose dependencies are satisfied.
        const byId = new Map(plan.map((s) => [s.id, s]));
        const readySteps = plan.filter(
          (s) =>
            s.status === "pending" &&
            (s.dependsOn ?? []).every((depId) => byId.get(depId)?.status === "done"),
        );

        if (readySteps.length > 0) {
          const budget = checkDelegationBudget(deps.store, task.id, readySteps.length);
          if (budget.allowedCount === 0) {
            await ctx.primitives.updatePlan(plan);
            if (plan.some((s) => s.status === "running")) {
              return { action: "sleep" };
            }
            throw new NangoError(
              "INVALID_STATE",
              budget.reason ?? "Delegation budget exhausted before plan wave dispatch",
            );
          }
          const waveSteps = readySteps.slice(0, budget.allowedCount);
          const specs = waveSteps.map((step) => {
            const depNotes = (step.dependsOn ?? [])
              .map((depId) => {
                const depStep = byId.get(depId);
                const depChild = depStep?.taskId ? childById.get(depStep.taskId) : undefined;
                if (!depChild?.outcomeSummary) return null;
                return `- [${depId}] ${depStep?.title}: ${depChild.outcomeSummary}`;
              })
              .filter((x): x is string => Boolean(x));
            const baseGoal = step.goal ?? `Execute plan step: ${step.title}`;
            const goal =
              depNotes.length > 0
                ? `${baseGoal}\n\nCompleted prerequisite step results:\n${depNotes.join("\n")}`
                : baseGoal;
            const resolved = step.agentId ? deps.resolveDelegateTarget(step.agentId) : null;
            return {
              title: step.title,
              goal,
              agentId: resolved?.agentId ?? step.agentId,
              executorKind: resolved?.executorKind,
              strategy: resolved?.strategy ?? ("react" as const),
              unattended: ctx.unattended,
              input: {
                planStepId: step.id,
                ...(step.dependsOn ? { dependsOn: step.dependsOn } : {}),
              },
            };
          });

          // CONTRACT: Commit ready wave, plan step bindings, kernel-issued joinGroupId, and parent waitFor atomically.
          await ctx.primitives.spawnBatch(specs, {
            waitForJoin: true,
            plan: { steps: plan, stepIds: waveSteps.map((s) => s.id) },
          });
          return { action: "sleep" };
        }

        await ctx.primitives.updatePlan(plan);
        if (plan.some((s) => s.status === "running")) {
          return { action: "sleep" };
        }
        return { action: "synthesize", plan };
      };

      const existingChildren = deps.store.listTasks({ parentTaskId: task.id });
      const hasJoinWake = ctx.wakeEvent?.eventType === "join_group.completed";
      if (
        task.plan &&
        task.plan.length > 0 &&
        (ctx.resumeFromSleep || hasJoinWake || existingChildren.length > 0)
      ) {
        const next = await reconcileAndAdvance(task.plan);
        if (next.action === "sleep") {
          return { status: "sleeping" };
        }

        // Synthesize with the intended agent's context using persisted task-tree outcomes.
        const latestChildren = deps.store.listTasks({ parentTaskId: task.id });
        const childById = new Map(latestChildren.map((c) => [c.id, c]));
        const stepEvidence = next.plan.map((s) => {
          const child = s.taskId ? childById.get(s.taskId) : undefined;
          return JSON.stringify({
            stepId: s.id,
            title: s.title,
            status: s.status,
            agentId: s.agentId,
            taskId: s.taskId,
            outcomeSummary: child?.outcomeSummary ?? null,
            error: child?.error ?? null,
            ...(s.notes ? { notes: s.notes } : {}),
          });
        });
        const limits = deps.resolveLimits?.(ctx.agentId, ctx);
        const synthesisTools = buildHumanInteractionTools(
          ctx,
          deps.store,
          deps.resolveDeniedTools?.(ctx.agentId),
        );
        const mountedTools = new Set<string>(Object.keys(synthesisTools));
        const baseSystem = deps.resolveSystem?.(ctx.agentId, ctx, mountedTools);
        const synthesisSystem = [
          baseSystem,
          "Synthesize the plan step results from the task tree into a concise final report. Explicitly report any failed or skipped steps without claiming they succeeded.",
        ]
          .filter(Boolean)
          .join("\n\n");
        const baseTurnCtx = deps.resolveTurnContext?.(ctx.agentId, ctx, mountedTools);
        const turnContext = [baseTurnCtx, `## Plan Step Outcomes\n${stepEvidence.join("\n")}`]
          .filter(Boolean)
          .join("\n\n");

        const out = await runAgentLoop(
          ctx,
          {
            store: deps.store,
            inbox: deps.inbox,
            invoker: deps.invoker,
            model: deps.resolveModel(ctx.agentId, ctx),
            system: synthesisSystem,
            turnContext,
            tools: Object.keys(synthesisTools).length > 0 ? synthesisTools : undefined,
            contextWindowTokens: limits?.contextWindowTokens,
            redactText: deps.redactText,
            getRedactHoldBack: deps.getRedactHoldBack,
          },
          signal,
        );

        const failedSteps = next.plan.filter((s) => s.status === "failed");
        if (failedSteps.length > 0 && out.status === "completed") {
          return {
            status: "failed",
            summary: out.text,
            error: `Plan failed: step(s) ${failedSteps.map((s) => s.id).join(", ")} failed`,
            usage: out.usage,
          };
        }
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
          validatePlanDag(plan);
          const next = await reconcileAndAdvance(plan);
          if (next.action === "sleep") return { status: "sleeping" };
          return { status: "completed", summary: "No runnable steps in plan." };
        }
      }

      let submittedSteps: PlanStep[] | null = null;
      const submitPlanTools: ToolSet = {
        submit_plan: tool({
          description:
            "Submit a validated DAG of execution steps for user confirmation. Call this tool once with all steps.",
          inputSchema: SubmitPlanInputSchema,
          execute: async ({ steps: rawSteps }) => {
            const depthBudget = checkDelegationBudget(deps.store, ctx.task.id, 0);
            if (!depthBudget.ok) {
              return toolError(
                "POLICY_DENIED",
                depthBudget.reason ?? "Delegation depth limit reached",
              );
            }
            const steps: PlanStep[] = rawSteps.map((s) => ({
              id: s.id,
              title: s.title,
              ...(s.goal ? { goal: s.goal } : {}),
              status: "pending",
              ...(s.agentId ? { agentId: s.agentId } : {}),
              ...(s.dependsOn && s.dependsOn.length > 0 ? { dependsOn: s.dependsOn } : {}),
            }));
            try {
              validatePlanDag(steps);
              for (const s of steps) {
                if (s.agentId) deps.resolveDelegateTarget(s.agentId);
              }
            } catch (err) {
              return toolError(
                "INVALID_ARGUMENT",
                err instanceof Error ? err.message : String(err),
              );
            }
            submittedSteps = steps;
            await ctx.primitives.updatePlan(steps);
            await ctx.primitives.ask({
              kind: "plan_confirm",
              title: `Confirm plan (${steps.length} steps)`,
              payload: { steps },
            });
            return { stepCount: steps.length };
          },
        }),
        ...buildHumanInteractionTools(ctx, deps.store, deps.resolveDeniedTools?.(ctx.agentId)),
      };

      const mountedPlanTools = new Set<string>(Object.keys(submitPlanTools));
      const baseSystem = deps.resolveSystem?.(ctx.agentId, ctx, mountedPlanTools);
      const planSystem = [
        baseSystem,
        "Create a structured execution plan by calling the `submit_plan` tool with a non-empty `steps` array (`id`, `title`, optional `goal`, `agentId`, `dependsOn`). Use `dependsOn` only when a step requires earlier steps to finish first.",
      ]
        .filter(Boolean)
        .join("\n\n");
      const limits = deps.resolveLimits?.(ctx.agentId, ctx);
      const planOut = await runAgentLoop(
        planConfirm ? { ...ctx, resumeInteractions: [] } : ctx,
        {
          store: deps.store,
          inbox: deps.inbox,
          invoker: deps.invoker,
          model: deps.resolveModel(ctx.agentId, ctx),
          system: planSystem,
          turnContext: deps.resolveTurnContext?.(ctx.agentId, ctx, mountedPlanTools),
          tools: submitPlanTools,
          maxSteps: 4,
          contextWindowTokens: limits?.contextWindowTokens,
          summarizeOnMaxSteps: false,
          redactText: deps.redactText,
          getRedactHoldBack: deps.getRedactHoldBack,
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
      if (!submittedSteps) {
        return {
          status: "failed",
          error: "Plan generation failed: model did not call submit_plan with a valid plan",
          usage: planOut.usage,
        };
      }
      return { status: "waiting", usage: planOut.usage };
    },
  };
}
