// Boot recovery & graceful shutdown semantics. See docs/02-kernel/state-machine-and-recovery.md.
import { NangoError, type TaskRecord } from "@nango/shared";
import type { KernelStore } from "./store.js";

export interface RecoveryReport {
  recoveredRuns: string[];
  crashedTasks: string[];
  resumedExternalTasks: string[];
  backfilledToolCalls: number;
  preservedInteractions: number;
  orphanInteractionsCancelled: number;
  expiredInteractions: number;
  healedWaitingTasks: number;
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

// SECURITY/CONTRACT: Never blindly replay side-effectful tool calls after a crash.
export function recoverOnBoot(store: KernelStore): RecoveryReport {
  const check = store.db.sqlite.prepare("PRAGMA quick_check").get() as
    | { quick_check?: string }
    | undefined;
  if (check?.quick_check !== "ok") {
    throw new NangoError(
      "INTERNAL",
      `SQLite integrity check failed on boot: ${String(check?.quick_check ?? "unknown")}`,
    );
  }

  return store.db.tx(() => {
    const now = new Date().toISOString();
    const staleRuns = store.listRuns({ status: "running" });
    const recoveredRuns: string[] = [];
    const crashedTasks: string[] = [];
    const resumedExternalTasks: string[] = [];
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

      const events = store.listRunEvents(run.id);
      const completed = new Set<string>();
      for (const e of events) {
        if (e.eventType === "tool.result") {
          const id = (e.payload as { toolCallId?: string }).toolCallId;
          if (id) completed.add(id);
        }
      }
      for (const e of events) {
        if (e.eventType === "tool.call") {
          const p = e.payload as { toolCallId?: string; toolName?: string };
          if (p.toolCallId && !completed.has(p.toolCallId)) {
            store.appendRunEvent(run.id, e.stepNo, "tool.result", {
              toolCallId: p.toolCallId,
              toolName: p.toolName ?? "unknown",
              result: INTERRUPTED_TOOL_RESULT,
              isError: true,
            });
            backfilledToolCalls++;
          }
        }
      }

      store.db.sqlite
        .prepare(
          `UPDATE run SET status = 'crashed', finished_at = ?, error = 'process_crashed' WHERE id = ?`,
        )
        .run(now, run.id);
      recoveredRuns.push(run.id);

      const task = store.getTask(run.taskId);
      if (task && task.status === "running") {
        store.updateTask(task.id, { status: "failed", error: "process_crashed", completedAt: now });
        crashedTasks.push(task.id);
      }
    }

    // Handle orphaned tasks left 'running' without an active run row.
    const orphanTasks = store.listTasks({ status: "running" });
    for (const task of orphanTasks) {
      store.updateTask(task.id, { status: "failed", error: "process_crashed", completedAt: now });
      crashedTasks.push(task.id);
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
          store.updateTask(wt.id, {
            status: "failed",
            error: "interaction_expired",
            completedAt: now,
          });
        }
        healedWaitingTasks++;
      }
    }

    const preservedInteractions = store.listInteractions({ status: "pending" }).length;
    return {
      recoveredRuns,
      crashedTasks,
      resumedExternalTasks,
      backfilledToolCalls,
      preservedInteractions,
      orphanInteractionsCancelled,
      expiredInteractions,
      healedWaitingTasks,
    };
  });
}

// Graceful shutdown requeues active tasks so they resume transparently on next boot.
export function markGracefulShutdown(
  store: KernelStore,
  active: Array<{ runId: string; task: TaskRecord }>,
): void {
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
      store.db.sqlite
        .prepare(
          `UPDATE run SET status = 'interrupted', finished_at = ?, error = 'graceful_shutdown' WHERE id = ? AND status = 'running'`,
        )
        .run(now, item.runId);
      const current = store.getTask(item.task.id);
      if (current && current.status === "running") {
        store.updateTask(current.id, { status: "queued", error: null });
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
