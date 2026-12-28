// Kernel-owned atomic task/run terminal lifecycle transitions (K-3, K-4).
import {
  DEFAULT_USER_ID,
  isTerminalTaskStatus,
  type CanonicalEvent,
  type RunMetrics,
  type TaskRecord,
  type TokenUsage,
} from "@nango/shared";
import { matchesWaitCondition, type InboxManager } from "./inbox-outbox.js";
import type { KernelStore } from "./store.js";

export interface FinishRunInput {
  taskId: string;
  runId?: string | null;
  status: "completed" | "failed" | "cancelled";
  stepNo?: number;
  summary?: string;
  error?: string;
  errorDetail?: Record<string, unknown>;
  usage?: TokenUsage;
  metrics?: Partial<RunMetrics>;
  emitTerminalEvent?: boolean;
}

export interface FinishRunResult {
  transitioned: boolean;
  task: TaskRecord | null;
  terminalEvent?: CanonicalEvent;
  wokenTaskIds: string[];
}

export interface LifecycleDeps {
  store: KernelStore;
  inbox: InboxManager;
  defaultNotifyChannels: readonly string[];
}

// CONTRACT: Single idempotent terminal transition for success, error, cancel, expiry, missing
// executor, and recovery. Commits task/run status, terminal event, parent delivery/wake, and
// deduped outbox intents in ONE SQLite transaction; callers schedule woken tasks AFTER commit.
export function finishRun(deps: LifecycleDeps, input: FinishRunInput): FinishRunResult {
  const { store, inbox, defaultNotifyChannels } = deps;

  return store.db.tx(() => {
    const task = store.getTask(input.taskId);
    if (!task) {
      return { transitioned: false, task: null, wokenTaskIds: [] };
    }
    if (isTerminalTaskStatus(task.status)) {
      return { transitioned: false, task, wokenTaskIds: [] };
    }

    const runs = store.listRuns({ taskId: task.id });
    const latestRun = runs[runs.length - 1];
    let targetRun = input.runId ? store.getRun(input.runId) : null;

    if (input.runId) {
      if (!targetRun || targetRun.taskId !== task.id) {
        return { transitioned: false, task, wokenTaskIds: [] };
      }
      // Reject stale attempt outcomes if a newer attempt already exists or this run is already terminal.
      if (latestRun && targetRun.attemptNo < latestRun.attemptNo) {
        return { transitioned: false, task, wokenTaskIds: [] };
      }
      if (
        targetRun.status !== "running" &&
        targetRun.status !== "waiting" &&
        targetRun.status !== "sleeping"
      ) {
        return { transitioned: false, task, wokenTaskIds: [] };
      }
    } else {
      targetRun = null;
    }

    const attemptNo = targetRun?.attemptNo ?? latestRun?.attemptNo ?? 0;
    const now = new Date().toISOString();
    const errorText = input.status === "completed" ? null : (input.error ?? null);

    // Conditional transition: first valid committed terminal status wins.
    const taskUpdate = store.db.sqlite
      .prepare(
        `UPDATE task
         SET status = ?,
             outcome_summary = COALESCE(?, outcome_summary),
             error = COALESCE(?, error),
             wait_for_json = NULL,
             completed_at = ?,
             updated_at = ?
         WHERE id = ? AND status NOT IN ('completed', 'failed', 'cancelled')`,
      )
      .run(
        input.status,
        input.summary !== undefined ? input.summary : null,
        errorText,
        now,
        now,
        task.id,
      );

    if (Number(taskUpdate.changes) !== 1) {
      return { transitioned: false, task: store.getTask(task.id), wokenTaskIds: [] };
    }

    if (targetRun) {
      store.db.sqlite
        .prepare(
          `UPDATE run
           SET status = ?,
               finished_at = ?,
               error = COALESCE(?, error),
               usage_json = COALESCE(?, usage_json)
           WHERE id = ? AND status IN ('running', 'waiting', 'sleeping')`,
        )
        .run(
          input.status,
          now,
          errorText,
          input.usage ? JSON.stringify(input.usage) : null,
          targetRun.id,
        );
    } else if (input.status === "cancelled" || input.status === "failed") {
      store.db.sqlite
        .prepare(
          `UPDATE run
           SET status = ?,
               finished_at = ?,
               error = COALESCE(?, error)
           WHERE task_id = ? AND status IN ('running', 'waiting', 'sleeping')`,
        )
        .run(input.status, now, errorText, task.id);
    }

    if (input.status === "cancelled") {
      store.cancelPendingInteractions(task.id);
    }

    const session = store.getSession(task.sessionId);
    const userId = session?.userId ?? DEFAULT_USER_ID;

    let terminalEvent: CanonicalEvent | undefined;
    if (targetRun && input.emitTerminalEvent !== false) {
      const stepNo = input.stepNo ?? targetRun.stepCursor;
      const toolRow = store.db.sqlite
        .prepare(
          `SELECT COUNT(*) AS cnt FROM run_event re
           JOIN run r ON r.id = re.run_id
           WHERE r.task_id = ? AND re.event_type = 'tool.call'`,
        )
        .get(task.id) as { cnt: number };
      const intRow = store.db.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM interaction WHERE task_id = ?`)
        .get(task.id) as { cnt: number };
      const childRow = store.db.sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM task WHERE parent_task_id = ?`)
        .get(task.id) as { cnt: number };
      const startedMs = new Date(task.createdAt).getTime();
      const computedMetrics: RunMetrics = {
        strategyId: input.metrics?.strategyId ?? task.strategy,
        strategyVersion: input.metrics?.strategyVersion ?? "1",
        durationMs:
          input.metrics?.durationMs ??
          (Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0),
        tokens: input.metrics?.tokens ??
          input.usage ??
          targetRun.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        toolCallCount: input.metrics?.toolCallCount ?? Number(toolRow.cnt),
        interventionCount: input.metrics?.interventionCount ?? Number(intRow.cnt),
        childTaskCount: input.metrics?.childTaskCount ?? Number(childRow.cnt),
      };

      if (input.status === "completed") {
        const payload = {
          status: "completed" as const,
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          ...(input.usage ? { usage: input.usage } : {}),
          metrics: computedMetrics,
        };
        const evt = store.appendRunEvent(targetRun.id, stepNo, "run.finished", payload);
        terminalEvent = {
          type: "run.finished",
          runId: targetRun.id,
          taskId: task.id,
          sessionId: task.sessionId,
          userId,
          stepNo: evt.stepNo,
          seq: evt.seq,
          timestamp: evt.createdAt,
          payload,
        };
      } else {
        const payload = {
          ...(input.errorDetail ?? {}),
          error: input.error ?? input.status,
          metrics: computedMetrics,
        };
        const evt = store.appendRunEvent(targetRun.id, stepNo, "run.failed", payload);
        terminalEvent = {
          type: "run.failed",
          runId: targetRun.id,
          taskId: task.id,
          sessionId: task.sessionId,
          userId,
          stepNo: evt.stepNo,
          seq: evt.seq,
          timestamp: evt.createdAt,
          payload,
        };
      }
    }

    const finalTask = store.getTaskOrThrow(task.id);
    const wokenTaskIds: string[] = [];

    // Parent delivery & exact wait matching inside the same transaction.
    if (finalTask.joinGroupId) {
      const joinState = inbox.checkJoinGroupCompletion(
        finalTask.joinGroupId,
        finalTask.parentTaskId ?? undefined,
      );
      if (joinState.completed && joinState.emitted && joinState.parentTaskId) {
        const parent = store.getTask(joinState.parentTaskId);
        if (
          parent &&
          parent.status === "sleeping" &&
          parent.waitFor &&
          matchesWaitCondition(parent.waitFor, {
            eventType: "join_group.completed",
            source: "task_result",
            payload: {
              joinGroupId: finalTask.joinGroupId,
              parentTaskId: finalTask.parentTaskId,
            },
          })
        ) {
          const woke = store.db.sqlite
            .prepare(
              `UPDATE task
               SET status = 'queued', wait_for_json = NULL, wake_receipt_id = ?, updated_at = ?
               WHERE id = ? AND status = 'sleeping'`,
            )
            .run(joinState.inboxId ?? null, now, parent.id);
          if (Number(woke.changes) === 1) {
            wokenTaskIds.push(parent.id);
          }
        }
      }
    } else if (finalTask.deliveryMode === "continue" && finalTask.parentTaskId) {
      const parent = store.getTask(finalTask.parentTaskId);
      if (parent) {
        const { wokenTasks } = inbox.enqueue({
          sessionId: parent.sessionId,
          source: "task_result",
          eventType: "subtask.completed",
          dedupeKey: `subtask_done:${finalTask.id}:${attemptNo}`,
          payload: {
            taskId: finalTask.id,
            title: finalTask.title,
            status: finalTask.status,
            summary: finalTask.outcomeSummary,
            error: finalTask.error,
          },
        });
        for (const t of wokenTasks) wokenTaskIds.push(t.id);
      }
    }

    // Deduped outbox notification intent inside the same transaction.
    if (finalTask.deliveryMode === "notify") {
      for (const channel of defaultNotifyChannels) {
        const dedupeKey = `terminal:${finalTask.id}:${attemptNo}:${channel}`;
        store.enqueueOutbox(
          finalTask.id,
          channel,
          {
            type: `task.${finalTask.status}`,
            userId,
            taskId: finalTask.id,
            title: finalTask.title,
            summary: finalTask.outcomeSummary,
            error: finalTask.error,
          },
          dedupeKey,
        );
      }
    }

    // Recompute session state atomically.
    const sessionTasks = store.listTasks({ sessionId: finalTask.sessionId });
    const hasRunning = sessionTasks.some((t) => t.status === "running");
    const hasSleeping = sessionTasks.some((t) => t.status === "sleeping");
    store.updateSession(finalTask.sessionId, {
      state: hasRunning ? "busy" : hasSleeping ? "sleeping" : "idle",
    });

    return { transitioned: true, task: finalTask, terminalEvent, wokenTaskIds };
  });
}
