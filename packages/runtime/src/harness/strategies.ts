// Composable orchestration strategies over the 7 kernel primitives.
import type { InboxManager, KernelStore } from "@nango/kernel";
import type {
  OrchestrationStrategy,
  PlanStep,
  RunContext,
  StrategyResult,
  ToolRiskLevel,
} from "@nango/shared";
import { createId, isTerminalTaskStatus } from "@nango/shared";
import type { LanguageModel, ToolSet } from "ai";
import { tool } from "ai";
import { z } from "zod";
import { runAgentLoop } from "./agent-loop.js";

export interface ResolvedToolBundle {
  tools: ToolSet;
  writeTools?: Set<string>;
  approvalTools?: Set<string>;
  toolRisks?: Map<string, ToolRiskLevel>;
}

export interface StrategyDeps {
  store: KernelStore;
  inbox: InboxManager;
  resolveModel: (agentId: string, ctx: RunContext) => LanguageModel;
  resolveTools?: (
    agentId: string,
    ctx: RunContext,
    signal: AbortSignal,
  ) => ResolvedToolBundle | Promise<ResolvedToolBundle>;
  resolveSystem?: (agentId: string, ctx: RunContext) => string | undefined;
  resolveLimits?: (
    agentId: string,
    ctx: RunContext,
  ) => { maxSteps?: number; maxConsecutiveToolErrors?: number } | undefined;
  resolveCallToolMeta?: (
    toolName: string,
  ) => { isWrite?: boolean; requiresApproval?: boolean; riskLevel?: ToolRiskLevel } | undefined;
  sanitizeToolOutput?: (toolName: string, output: unknown) => unknown;
}

export function createReactStrategy(deps: StrategyDeps): OrchestrationStrategy {
  return {
    id: "react",
    async execute(ctx, signal): Promise<StrategyResult> {
      const resolved = await deps.resolveTools?.(ctx.agentId, ctx, signal);
      const limits = deps.resolveLimits?.(ctx.agentId, ctx);
      const out = await runAgentLoop(
        ctx,
        {
          store: deps.store,
          inbox: deps.inbox,
          model: deps.resolveModel(ctx.agentId, ctx),
          system: deps.resolveSystem?.(ctx.agentId, ctx),
          tools: resolved?.tools,
          writeTools: resolved?.writeTools,
          approvalTools: resolved?.approvalTools,
          toolRisks: resolved?.toolRisks,
          maxSteps: limits?.maxSteps,
          maxConsecutiveToolErrors: limits?.maxConsecutiveToolErrors,
          resolveCallToolMeta: deps.resolveCallToolMeta,
          sanitizeToolOutput: deps.sanitizeToolOutput,
        },
        signal,
      );
      return { status: out.status, summary: out.text, error: out.error };
    },
  };
}

export function createSupervisorStrategy(deps: StrategyDeps): OrchestrationStrategy {
  return {
    id: "supervisor",
    async execute(ctx, signal): Promise<StrategyResult> {
      const resolved = await deps.resolveTools?.(ctx.agentId, ctx, signal);
      const limits = deps.resolveLimits?.(ctx.agentId, ctx);
      const orchTools: ToolSet = {
        ...(resolved?.tools ?? {}),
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
          execute: async (input) => ctx.primitives.ask(input),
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

      const out = await runAgentLoop(
        ctx,
        {
          store: deps.store,
          inbox: deps.inbox,
          model: deps.resolveModel(ctx.agentId, ctx),
          system: deps.resolveSystem?.(ctx.agentId, ctx),
          tools: orchTools,
          writeTools: resolved?.writeTools,
          approvalTools: resolved?.approvalTools,
          toolRisks: resolved?.toolRisks,
          maxSteps: limits?.maxSteps,
          maxConsecutiveToolErrors: limits?.maxConsecutiveToolErrors,
          resolveCallToolMeta: deps.resolveCallToolMeta,
          sanitizeToolOutput: deps.sanitizeToolOutput,
        },
        signal,
      );
      return { status: out.status, summary: out.text, error: out.error };
    },
  };
}

// Plan-Execute: plan -> optional confirm -> parallel spawn(join_all) -> sleep -> synthesize on single wake.
export function createPlanExecuteStrategy(deps: StrategyDeps): OrchestrationStrategy {
  return {
    id: "plan_execute",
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
        return { status: out.status, summary: out.text, error: out.error };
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
            const committed = deps.store.commitStepCheckpoint({
              runId: ctx.run.id,
              taskId: task.id,
              stepNo: ctx.run.stepCursor,
              events: [{ eventType: "run.failed", payload: { error: "plan_rejected" } }],
              runStatus: "cancelled",
              taskStatus: "cancelled",
              error: "plan_rejected",
            });
            const failEvt = committed.events[0];
            ctx.emit({
              type: "run.failed",
              runId: ctx.run.id,
              taskId: task.id,
              sessionId: ctx.sessionId,
              userId: ctx.userId,
              stepNo: ctx.run.stepCursor,
              seq: failEvt?.seq ?? deps.store.nextEventSeq(ctx.run.id),
              timestamp: failEvt?.createdAt ?? new Date().toISOString(),
              payload: { error: "plan_rejected" },
            });
            return { status: "failed", error: "plan_rejected" };
          }
        }
        if (approved) {
          const plan = task.plan ?? [];
          const groupId = createId("grp");
          const children = await ctx.primitives.spawnBatch(
            plan.map((step) => ({
              title: step.title,
              goal: `Execute plan step: ${step.title}`,
              agentId: step.agentId,
              strategy: "react" as const,
              joinGroupId: groupId,
              deliveryMode: "join_all" as const,
            })),
          );
          const updated: PlanStep[] = plan.map((step, idx) => ({
            ...step,
            status: "running",
            taskId: children[idx]?.id,
          }));
          await ctx.primitives.updatePlan(updated);
          await ctx.primitives.waitFor({ eventTypes: ["join_group.completed"], meta: { groupId } });
          return { status: "sleeping" };
        }
      }

      const planOut = await runAgentLoop(
        planConfirm ? { ...ctx, resumeInteractions: [] } : ctx,
        {
          store: deps.store,
          inbox: deps.inbox,
          model: deps.resolveModel(ctx.agentId, ctx),
          system:
            'Respond with a JSON array of plan steps: [{"id":"s1","title":"...","status":"pending"}].',
          maxSteps: 2,
          finalizeTask: false,
        },
        signal,
      );
      if (planOut.status !== "completed") {
        return { status: planOut.status, error: planOut.error };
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

// Router: classify once -> runtime handoff to target agent -> continue in react loop.
export function createRouterStrategy(
  deps: StrategyDeps,
  classify: (goal: string) => Promise<{ targetAgentId: string; summary: string }>,
): OrchestrationStrategy {
  return {
    id: "router",
    async execute(ctx, signal): Promise<StrategyResult> {
      const route = await classify(ctx.task.goal);
      await ctx.primitives.handoff(route.targetAgentId, route.summary);
      const nextCtx: RunContext = { ...ctx, agentId: route.targetAgentId };
      return createReactStrategy(deps).execute(nextCtx, signal);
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
