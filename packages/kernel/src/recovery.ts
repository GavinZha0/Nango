// Boot recovery & graceful shutdown semantics. See docs/02-kernel/state-machine-and-recovery.md.
import type { TaskRecord } from "@nango/shared";
import type { KernelStore } from "./store.js";

export interface RecoveryReport {
  recoveredRuns: string[];
  crashedTasks: string[];
  backfilledToolCalls: number;
  preservedInteractions: number;
}

export const INTERRUPTED_TOOL_RESULT = {
  status: "interrupted",
  message:
    "Process interrupted before tool completed; outcome is unknown. Verify external state before retrying.",
} as const;

// SECURITY/CONTRACT: Never blindly replay side-effectful tool calls after a crash.
export function recoverOnBoot(store: KernelStore): RecoveryReport {
  return store.db.tx(() => {
    const now = new Date().toISOString();
    const staleRuns = store.listRuns({ status: "running" });
    const recoveredRuns: string[] = [];
    const crashedTasks: string[] = [];
    let backfilledToolCalls = 0;

    for (const run of staleRuns) {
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

    // Reset any session stuck in 'busy'.
    store.db.sqlite
      .prepare(`UPDATE session SET state = 'idle', updated_at = ? WHERE state = 'busy'`)
      .run(now);

    const preservedInteractions = store.listInteractions({ status: "pending" }).length;
    return { recoveredRuns, crashedTasks, backfilledToolCalls, preservedInteractions };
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
      .prepare(`UPDATE session SET state = 'idle', updated_at = ? WHERE state = 'busy'`)
      .run(now);
  });
}
