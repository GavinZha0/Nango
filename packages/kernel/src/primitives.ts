// The 7 orthogonal orchestration primitives. See docs/02-kernel/orchestration.md.
import { createId, isTerminalTaskStatus } from "@nango/shared";
import type {
  AskSpec,
  KernelPrimitives,
  PlanStep,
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
  onEvent?: (eventType: string, payload: unknown) => void;
}

export function createPrimitives(ctx: PrimitivesContext): KernelPrimitives {
  const { store, inbox } = ctx;

  return {
    async spawn(spec: SpawnSpec): Promise<TaskRecord> {
      const parent = store.getTaskOrThrow(ctx.taskId);
      const session = store.getSessionOrThrow(ctx.sessionId);
      const childSession =
        spec.deliveryMode === "notify"
          ? session
          : store.createSession({
              activeAgentId: spec.agentId ?? session.activeAgentId,
              workingDir: spec.workingDir ?? parent.workingDir ?? session.workingDir,
            });

      const child = store.createTask({
        sessionId: childSession.id,
        parentTaskId: parent.id,
        title: spec.title,
        goal: spec.goal,
        strategy: spec.strategy ?? "react",
        joinGroupId: spec.joinGroupId ?? null,
        deliveryMode: spec.deliveryMode ?? "continue",
        workingDir: spec.workingDir ?? parent.workingDir ?? session.workingDir,
        unattended: spec.unattended ?? true,
        status: "queued",
      });
      ctx.scheduleTask(child.id);
      return child;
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
        dedupeKey: `msg:${ctx.runId}:${targetTaskId}:${Date.now()}`,
        payload: { fromTaskId: ctx.taskId, text: message },
      });
      for (const t of wokenTasks) ctx.scheduleTask(t.id);
    },

    async handoff(
      targetAgentId: string,
      summary: string,
    ): Promise<{ fromAgentId: string; toAgentId: string }> {
      const payload = store.db.tx(() => {
        const session = store.getSessionOrThrow(ctx.sessionId);
        const fromAgentId = session.activeAgentId;
        store.updateSession(session.id, { activeAgentId: targetAgentId, summary });
        const p = { fromAgentId, toAgentId: targetAgentId, summary };
        store.appendRunEvent(ctx.runId, ctx.stepNo(), "handoff.completed", p);
        return p;
      });
      ctx.onEvent?.("handoff.completed", payload);
      return { fromAgentId: payload.fromAgentId, toAgentId: payload.toAgentId };
    },

    async waitFor(condition: WaitForCondition): Promise<void> {
      const alreadyArrived = store.db.tx(() => {
        const unread = store.listInbox({ sessionId: ctx.sessionId, status: "unread" });
        const matched = unread.some((item) => matchesWaitCondition(condition, item));
        store.commitStepCheckpoint({
          runId: ctx.runId,
          taskId: ctx.taskId,
          stepNo: ctx.stepNo(),
          events: [{ eventType: "run.finished", payload: { status: "sleeping" } }],
          runStatus: "sleeping",
          taskStatus: matched ? "queued" : "sleeping",
          waitFor: matched ? null : condition,
        });
        return matched;
      });
      ctx.onEvent?.("run.finished", { status: "sleeping" });
      if (alreadyArrived) {
        ctx.scheduleTask(ctx.taskId);
      }
    },

    async updatePlan(steps: PlanStep[]): Promise<void> {
      const payload = { steps };
      store.db.tx(() => {
        store.updateTask(ctx.taskId, { plan: steps });
        store.appendRunEvent(ctx.runId, ctx.stepNo(), "plan.updated", payload);
      });
      ctx.onEvent?.("plan.updated", payload);
    },

    async ask(spec: AskSpec): Promise<{ interactionId: string }> {
      const interactionId = createId("int");
      const evtPayload = {
        interactionId,
        kind: spec.kind,
        title: spec.title,
        payload: spec.payload,
      };
      store.commitStepCheckpoint({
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
        outbox: [
          {
            channel: "desktop",
            payload: {
              type: "interaction.requested",
              taskId: ctx.taskId,
              kind: spec.kind,
              title: spec.title,
            },
          },
        ],
      });
      ctx.onEvent?.("interaction.requested", evtPayload);
      return { interactionId };
    },
  };
}
