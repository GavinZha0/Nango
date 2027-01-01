// The 7 orthogonal orchestration primitives. See docs/02-kernel/orchestration.md.
import { NangoError, createId, isTerminalTaskStatus } from "@nango/shared";
import type {
  AskSpec,
  KernelPrimitives,
  PlanStep,
  SpawnBatchOptions,
  SpawnSpec,
  TaskRecord,
  WaitForCondition,
} from "@nango/shared";
import { matchesWaitCondition, type InboxManager } from "./inbox-outbox.js";
import type { KernelStore } from "./store.js";

export interface PrimitivesContext {
  store: KernelStore;
  inbox: InboxManager;
  sessionId: string;
  taskId: string;
  runId: string;
  stepNo: () => number;
  scheduleTask: (taskId: string) => void;
  onEvent?: (eventType: string, payload: unknown, seq?: number) => void;
}

export function createPrimitives(ctx: PrimitivesContext): KernelPrimitives {
  const { store, inbox } = ctx;

  const createChildTask = (spec: SpawnSpec): TaskRecord => {
    const parent = store.getTaskOrThrow(ctx.taskId);
    const session = store.getSessionOrThrow(ctx.sessionId);
    const targetAgentId = spec.agentId ?? session.activeAgentId;
    const childSession = store.createSession({
      userId: session.userId,
      kind: "internal",
      activeAgentId: targetAgentId,
      workingDir: spec.workingDir ?? parent.workingDir ?? session.workingDir,
    });

    const unattended = spec.unattended ?? true;
    // SECURITY: Only synchronous (attended) delegated children inherit a parent's interactive
    // chat approval override (or an already-inherited override), never the parent agent's own config.
    const inheritApproval =
      !unattended &&
      parent.approvalMode != null &&
      (parent.approvalModeSource === "chat_override" || parent.approvalModeSource === "inherited");
    return store.createTask({
      sessionId: childSession.id,
      parentTaskId: parent.id,
      agentId: targetAgentId,
      executorKind: spec.executorKind ?? null,
      title: spec.title,
      goal: spec.goal,
      input: spec.input,
      strategy: spec.strategy ?? "react",
      joinGroupId: spec.joinGroupId ?? null,
      deliveryMode: spec.deliveryMode ?? "notify",
      workingDir: spec.workingDir ?? parent.workingDir ?? session.workingDir,
      unattended,
      ...(inheritApproval
        ? { approvalMode: parent.approvalMode, approvalModeSource: "inherited" as const }
        : {}),
      status: "queued",
    });
  };

  return {
    async spawn(spec: SpawnSpec): Promise<TaskRecord> {
      const child = store.db.tx(() => createChildTask(spec));
      ctx.scheduleTask(child.id);
      return child;
    },

    // CONTRACT: Create all fan-out children in one SQLite transaction before scheduling any of them
    // so an early-finishing child can never trigger premature join_all completion.
    // When waitForJoin is true, also issue a kernel-owned joinGroupId and commit the parent's
    // sleeping state + waitFor condition in the same transaction.
    async spawnBatch(specs: SpawnSpec[], opts?: SpawnBatchOptions): Promise<TaskRecord[]> {
      if (specs.length === 0) return [];
      if (opts?.plan && opts.plan.stepIds.length !== specs.length) {
        throw new NangoError(
          "INVALID_STATE",
          `spawnBatch plan.stepIds length (${opts.plan.stepIds.length}) must match specs length (${specs.length})`,
        );
      }

      const bindPlan = (children: TaskRecord[]): PlanStep[] | undefined => {
        if (!opts?.plan) return undefined;
        const spawnedByStepId = new Map(
          opts.plan.stepIds.map((stepId, i) => [stepId, children[i]?.id]),
        );
        return opts.plan.steps.map((s) => {
          const childId = spawnedByStepId.get(s.id);
          return childId ? { ...s, status: "running", taskId: childId } : s;
        });
      };

      if (opts?.waitForJoin) {
        const groupId = createId("grp");
        const waitFor: WaitForCondition = {
          eventTypes: ["join_group.completed"],
          meta: { joinGroupId: groupId },
          ...(opts.timeoutAt ? { timeoutAt: opts.timeoutAt } : {}),
        };
        const { children, committedEvents } = store.db.tx(() => {
          const created = specs.map((spec) =>
            createChildTask({
              ...spec,
              joinGroupId: groupId,
              deliveryMode: "join_all",
            }),
          );
          const updatedPlan = bindPlan(created);
          const res = store.commitStepCheckpoint({
            runId: ctx.runId,
            taskId: ctx.taskId,
            stepNo: ctx.stepNo(),
            events: [
              ...(updatedPlan
                ? [{ eventType: "plan.updated" as const, payload: { steps: updatedPlan } }]
                : []),
              { eventType: "run.finished" as const, payload: { status: "sleeping" } },
            ],
            runStatus: "sleeping",
            taskStatus: "sleeping",
            waitFor,
            ...(updatedPlan ? { plan: updatedPlan } : {}),
          });
          return { children: created, committedEvents: res.events };
        });
        for (const evt of committedEvents) {
          ctx.onEvent?.(evt.eventType, evt.payload, evt.seq);
        }
        for (const child of children) ctx.scheduleTask(child.id);
        return children;
      }

      const { children, planEvent } = store.db.tx(() => {
        const created = specs.map((spec) => createChildTask(spec));
        const updatedPlan = bindPlan(created);
        if (!updatedPlan) return { children: created, planEvent: null };
        store.updateTask(ctx.taskId, { plan: updatedPlan });
        const evt = store.appendRunEvent(ctx.runId, ctx.stepNo(), "plan.updated", {
          steps: updatedPlan,
        });
        return { children: created, planEvent: evt };
      });
      if (planEvent) {
        ctx.onEvent?.(planEvent.eventType, planEvent.payload, planEvent.seq);
      }
      for (const child of children) ctx.scheduleTask(child.id);
      return children;
    },

    async join(groupId: string): Promise<{ completed: boolean; tasks: TaskRecord[] }> {
      const tasks = store.listTasks({ joinGroupId: groupId });
      const completed = tasks.length > 0 && tasks.every((t) => isTerminalTaskStatus(t.status));
      return { completed, tasks };
    },

    async send(targetTaskId: string, message: string): Promise<void> {
      const target = store.getTaskOrThrow(targetTaskId);
      const { wokenTasks } = inbox.enqueue({
        sessionId: target.sessionId,
        source: "steering",
        eventType: "task.message",
        dedupeKey: `msg:${ctx.runId}:${targetTaskId}:${createId()}`,
        payload: { fromTaskId: ctx.taskId, text: message },
      });
      for (const t of wokenTasks) ctx.scheduleTask(t.id);
    },

    async handoff(
      targetAgentId: string,
      summary: string,
    ): Promise<{ fromAgentId: string; toAgentId: string }> {
      const { payload, seq } = store.db.tx(() => {
        const session = store.getSessionOrThrow(ctx.sessionId);
        const fromAgentId = session.activeAgentId;
        store.updateSession(session.id, { activeAgentId: targetAgentId, handoffSummary: summary });
        const p = { fromAgentId, toAgentId: targetAgentId, summary };
        const evt = store.appendRunEvent(ctx.runId, ctx.stepNo(), "handoff.completed", p);
        return { payload: p, seq: evt.seq };
      });
      ctx.onEvent?.("handoff.completed", payload, seq);
      return { fromAgentId: payload.fromAgentId, toAgentId: payload.toAgentId };
    },

    async waitFor(condition: WaitForCondition): Promise<void> {
      const { alreadyArrived, seq } = store.db.tx(() => {
        const unread = store.listInbox({ sessionId: ctx.sessionId, status: "unread" });
        const matched = unread.find((item) => matchesWaitCondition(condition, item));
        const res = store.commitStepCheckpoint({
          runId: ctx.runId,
          taskId: ctx.taskId,
          stepNo: ctx.stepNo(),
          events: [{ eventType: "run.finished", payload: { status: "sleeping" } }],
          runStatus: "sleeping",
          taskStatus: matched ? "queued" : "sleeping",
          waitFor: matched ? null : condition,
        });
        if (matched) {
          store.updateTask(ctx.taskId, { wakeReceiptId: matched.id });
        }
        return { alreadyArrived: Boolean(matched), seq: res.events[0]?.seq };
      });
      ctx.onEvent?.("run.finished", { status: "sleeping" }, seq);
      if (alreadyArrived) {
        ctx.scheduleTask(ctx.taskId);
      }
    },

    async updatePlan(steps: PlanStep[]): Promise<void> {
      const payload = { steps };
      const evt = store.db.tx(() => {
        store.updateTask(ctx.taskId, { plan: steps });
        return store.appendRunEvent(ctx.runId, ctx.stepNo(), "plan.updated", payload);
      });
      ctx.onEvent?.("plan.updated", payload, evt.seq);
    },

    async ask(spec: AskSpec): Promise<{ interactionId: string }> {
      const interactionId = createId("int");
      const evtPayload = {
        interactionId,
        kind: spec.kind,
        title: spec.title,
        payload: spec.payload,
      };
      const isUnattended = store.getTask(ctx.taskId)?.unattended === true;
      const res = store.commitStepCheckpoint({
        runId: ctx.runId,
        taskId: ctx.taskId,
        stepNo: ctx.stepNo(),
        events: [{ eventType: "interaction.requested", payload: evtPayload }],
        taskStatus: "waiting_interaction",
        runStatus: "waiting",
        interaction: {
          id: interactionId,
          toolCallId: spec.toolCallId ?? null,
          kind: spec.kind,
          title: spec.title,
          payload: spec.payload,
          expiresAt: spec.expiresAt ?? null,
        },
        ...(isUnattended
          ? {
              outbox: [
                {
                  channel: "desktop",
                  payload: {
                    type: "interaction.requested",
                    userId: store.getSessionOrThrow(ctx.sessionId).userId,
                    sessionId: ctx.sessionId,
                    taskId: ctx.taskId,
                    kind: spec.kind,
                    title: spec.title,
                  },
                },
              ],
            }
          : {}),
      });
      ctx.onEvent?.("interaction.requested", evtPayload, res.events[0]?.seq);
      return { interactionId };
    },
  };
}
