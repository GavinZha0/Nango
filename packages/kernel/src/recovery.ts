// Boot recovery, reconciliation, and graceful shutdown semantics (K-6, K-7).
// See docs/02-kernel/state-machine-and-recovery.md.
import { isTerminalTaskStatus, NangoError, type TaskRecord } from "@nango/shared";
import { InboxManager, matchesWaitCondition } from "./inbox-outbox.js";
import { finishRun, type LifecycleDeps } from "./lifecycle.js";
import type { KernelStore } from "./store.js";

export interface RecoveryReport {
  recoveredRuns: string[];
  crashedTasks: string[];
  resumedExternalTasks: string[];
  reconciledParents: string[];
  backfilledToolCalls: number;
  preservedInteractions: number;
  orphanInteractionsCancelled: number;
  expiredInteractions: number;
  healedWaitingTasks: number;
}

export interface RecoveryOptions {
  inbox?: InboxManager;
  defaultNotifyChannels?: readonly string[];
}

export const INTERRUPTED_TOOL_RESULT = {
  status: "interrupted",
  message:
    "Process interrupted before tool completed; outcome is unknown. Verify external state before retrying.",
} as const;

const DEFAULT_RECOVERY_SLEEP_TIMEOUT_MS = 30 * 60 * 1000;

function resolveRecoveryPollEventType(
  ref: { remoteTaskId?: string; pollEventType?: string } | null | undefined,
): string | null {
  if (!ref?.remoteTaskId || !ref.pollEventType) return null;
  return ref.pollEventType;
}

// Shared unknown-effect backfill used by both crash recovery and graceful shutdown (K-7).
export function backfillUnmatchedToolCalls(store: KernelStore, runId: string): number {
  const events = store.listRunEvents(runId);
  const completed = new Set<string>();
  for (const e of events) {
    if (e.eventType === "tool.result") {
      const id = (e.payload as { toolCallId?: string }).toolCallId;
      if (id) completed.add(id);
    }
  }
  let backfilled = 0;
  for (const e of events) {
    if (e.eventType === "tool.call") {
      const p = e.payload as { toolCallId?: string; toolName?: string };
      if (p.toolCallId && !completed.has(p.toolCallId)) {
        store.appendRunEvent(runId, e.stepNo, "tool.result", {
          toolCallId: p.toolCallId,
          toolName: p.toolName ?? "unknown",
          result: INTERRUPTED_TOOL_RESULT,
          isError: true,
        });
        backfilled++;
      }
    }
  }
  return backfilled;
}

// SECURITY/CONTRACT: Never blindly replay side-effectful tool calls after a crash.
export function recoverOnBoot(store: KernelStore, opts?: RecoveryOptions): RecoveryReport {
  const check = store.db.sqlite.prepare("PRAGMA quick_check").get() as
    | { quick_check?: string }
    | undefined;
  if (check?.quick_check !== "ok") {
    throw new NangoError(
      "INTERNAL",
      `SQLite integrity check failed on boot: ${String(check?.quick_check ?? "unknown")}`,
    );
  }

  const inbox = opts?.inbox ?? new InboxManager(store);
  const lifecycleDeps: LifecycleDeps = {
    store,
    inbox,
    defaultNotifyChannels: opts?.defaultNotifyChannels ?? ["desktop"],
  };

  return store.db.tx(() => {
    const now = new Date().toISOString();
    const staleRuns = store.listRuns({ status: "running" });
    const recoveredRuns: string[] = [];
    const crashedTasks: string[] = [];
    const resumedExternalTasks: string[] = [];
    const reconciledParents = new Set<string>();
    let backfilledToolCalls = 0;

    for (const run of staleRuns) {
      const ref = run.externalRef;
      const pollEventType = resolveRecoveryPollEventType(ref);

      if (pollEventType && ref) {
        store.db.sqlite
          .prepare(`UPDATE run SET status = 'sleeping', finished_at = ? WHERE id = ?`)
          .run(now, run.id);
        recoveredRuns.push(run.id);
        const task = store.getTask(run.taskId);
        if (task && task.status === "running") {
          const timeoutAt = new Date(Date.now() + DEFAULT_RECOVERY_SLEEP_TIMEOUT_MS).toISOString();
          store.updateTask(task.id, {
            status: "sleeping",
            waitFor: {
              eventTypes: [pollEventType],
              meta: { kind: ref.kind, remoteTaskId: ref.remoteTaskId },
              timeoutAt,
            },
          });
          resumedExternalTasks.push(task.id);
        }
        continue;
      }

      backfilledToolCalls += backfillUnmatchedToolCalls(store, run.id);

      store.db.sqlite
        .prepare(
          `UPDATE run SET status = 'crashed', finished_at = ?, error = 'process_crashed' WHERE id = ?`,
        )
        .run(now, run.id);
      recoveredRuns.push(run.id);

      // K-6: Route crashed task through finishRun so parent delivery & deduped outbox commit atomically.
      const res = finishRun(lifecycleDeps, {
        taskId: run.taskId,
        status: "failed",
        error: "process_crashed",
        emitTerminalEvent: false,
      });
      if (res.transitioned) {
        crashedTasks.push(run.taskId);
        for (const id of res.wokenTaskIds) reconciledParents.add(id);
      }
    }

    // Handle orphaned tasks left 'running' without an active run row.
    const orphanTasks = store.listTasks({ status: "running" });
    for (const task of orphanTasks) {
      const res = finishRun(lifecycleDeps, {
        taskId: task.id,
        status: "failed",
        error: "process_crashed",
        emitTerminalEvent: false,
      });
      if (res.transitioned) {
        crashedTasks.push(task.id);
        for (const id of res.wokenTaskIds) reconciledParents.add(id);
      }
    }

    // Cancel orphan pending interactions whose task is already terminal.
    const orphanRes = store.db.sqlite
      .prepare(
        `UPDATE interaction SET status = 'cancelled', resolved_at = ?
         WHERE status = 'pending' AND task_id IN (
           SELECT id FROM task WHERE status IN ('completed', 'failed', 'cancelled')
         )`,
      )
      .run(now);
    const orphanInteractionsCancelled = Number(orphanRes.changes);

    // Expire pending interactions whose deadline already passed.
    const expiredRes = store.db.sqlite
      .prepare(
        `UPDATE interaction SET status = 'expired', resolved_at = ?
         WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .run(now, now);
    const expiredInteractions = Number(expiredRes.changes);

    // Heal tasks stuck in 'waiting_interaction' with no pending interactions left.
    let healedWaitingTasks = 0;
    for (const wt of store.listTasks({ status: "waiting_interaction" })) {
      const stillPending = store.listInteractions({ taskId: wt.id, status: "pending" });
      if (stillPending.length === 0) {
        const unapplied = store.getUnappliedResolvedInteractions(wt.id);
        if (unapplied.length > 0) {
          store.updateTask(wt.id, { status: "queued" });
        } else {
          const res = finishRun(lifecycleDeps, {
            taskId: wt.id,
            status: "failed",
            error: "interaction_expired",
            emitTerminalEvent: false,
          });
          for (const id of res.wokenTaskIds) reconciledParents.add(id);
        }
        healedWaitingTasks++;
      }
    }

    // K-6: Idempotent boot reconciliation for sleeping parents whose join group or continue child
    // already reached terminal state before the previous process exited.
    for (const parent of store.listTasks({ status: "sleeping" })) {
      const groupId =
        parent.waitFor?.meta && typeof parent.waitFor.meta.groupId === "string"
          ? parent.waitFor.meta.groupId
          : null;
      if (
        groupId &&
        parent.waitFor &&
        matchesWaitCondition(parent.waitFor, {
          eventType: "join_group.completed",
          source: "task_result",
          payload: { joinGroupId: groupId, parentTaskId: parent.id },
        })
      ) {
        const joinState = inbox.checkJoinGroupCompletion(groupId, parent.id);
        if (joinState.completed) {
          const woke = store.db.sqlite
            .prepare(
              `UPDATE task
               SET status = 'queued', wait_for_json = NULL, wake_receipt_id = ?, updated_at = ?
               WHERE id = ? AND status = 'sleeping'`,
            )
            .run(joinState.inboxId ?? null, now, parent.id);
          if (Number(woke.changes) === 1) {
            reconciledParents.add(parent.id);
          }
        }
      }
    }

    for (const child of store.listTasks()) {
      if (
        child.parentTaskId &&
        child.deliveryMode === "continue" &&
        !child.joinGroupId &&
        isTerminalTaskStatus(child.status)
      ) {
        const parent = store.getTask(child.parentTaskId);
        if (!parent || parent.status !== "sleeping") continue;
        const runs = store.listRuns({ taskId: child.id });
        const attemptNo = runs[runs.length - 1]?.attemptNo ?? 0;
        const { wokenTasks } = inbox.enqueue({
          sessionId: parent.sessionId,
          source: "task_result",
          eventType: "subtask.completed",
          dedupeKey: `subtask_done:${child.id}:${attemptNo}`,
          payload: {
            taskId: child.id,
            title: child.title,
            status: child.status,
            summary: child.outcomeSummary,
            error: child.error,
          },
        });
        for (const t of wokenTasks) reconciledParents.add(t.id);
      }
    }

    // Reset any session stuck in 'busy' (preserving 'sleeping' if it has sleeping tasks).
    store.db.sqlite
      .prepare(
        `UPDATE session
         SET state = CASE
           WHEN EXISTS (SELECT 1 FROM task WHERE task.session_id = session.id AND task.status = 'sleeping')
           THEN 'sleeping'
           ELSE 'idle'
         END,
         updated_at = ?
         WHERE state = 'busy'`,
      )
      .run(now);

    const preservedInteractions = store.listInteractions({ status: "pending" }).length;
    return {
      recoveredRuns,
      crashedTasks,
      resumedExternalTasks,
      reconciledParents: [...reconciledParents],
      backfilledToolCalls,
      preservedInteractions,
      orphanInteractionsCancelled,
      expiredInteractions,
      healedWaitingTasks,
    };
  });
}

// Graceful shutdown applies the same unknown-effect rule as crash recovery (K-7):
// - Remote pollable handles (e.g. A2A) transition to sleeping for inspection on reboot.
// - Runs with an unmatched journaled tool.call get INTERRUPTED_TOOL_RESULT and fail for explicit review.
// - Runs at a safe boundary (no unmatched tool.call) requeue to resume transparently on next boot.
export function markGracefulShutdown(
  store: KernelStore,
  active: Array<{ runId: string; task: TaskRecord }>,
  opts?: RecoveryOptions,
): void {
  const inbox = opts?.inbox ?? new InboxManager(store);
  const lifecycleDeps: LifecycleDeps = {
    store,
    inbox,
    defaultNotifyChannels: opts?.defaultNotifyChannels ?? ["desktop"],
  };

  store.db.tx(() => {
    const now = new Date().toISOString();
    for (const item of active) {
      const runRec = store.getRun(item.runId);
      const ref = runRec?.externalRef;
      const pollEventType = resolveRecoveryPollEventType(ref);
      if (pollEventType && ref) {
        store.db.sqlite
          .prepare(
            `UPDATE run SET status = 'sleeping', finished_at = ? WHERE id = ? AND status = 'running'`,
          )
          .run(now, item.runId);
        const current = store.getTask(item.task.id);
        if (current && current.status === "running") {
          const timeoutAt = new Date(Date.now() + DEFAULT_RECOVERY_SLEEP_TIMEOUT_MS).toISOString();
          store.updateTask(current.id, {
            status: "sleeping",
            waitFor: {
              eventTypes: [pollEventType],
              meta: { kind: ref.kind, remoteTaskId: ref.remoteTaskId },
              timeoutAt,
            },
          });
        }
        continue;
      }

      const backfilled = backfillUnmatchedToolCalls(store, item.runId);
      store.db.sqlite
        .prepare(
          `UPDATE run SET status = 'interrupted', finished_at = ?, error = 'graceful_shutdown' WHERE id = ? AND status = 'running'`,
        )
        .run(now, item.runId);

      const current = store.getTask(item.task.id);
      if (current && current.status === "running") {
        if (backfilled > 0) {
          finishRun(lifecycleDeps, {
            taskId: current.id,
            status: "failed",
            error: "interrupted_unknown_effect",
            emitTerminalEvent: false,
          });
        } else {
          store.updateTask(current.id, { status: "queued", error: null });
        }
      }
    }
    store.db.sqlite
      .prepare(
        `UPDATE session
         SET state = CASE
           WHEN EXISTS (SELECT 1 FROM task WHERE task.session_id = session.id AND task.status = 'sleeping')
           THEN 'sleeping'
           ELSE 'idle'
         END,
         updated_at = ?
         WHERE state = 'busy'`,
      )
      .run(now);
  });
}
