import type { RunRecord, TaskRecord, TaskStatus } from "@nango/shared";
import { formatDurationMs } from "./format";

export type TaskSourceKind = "schedule" | "proactive" | "subtask" | "chat";

export const TASK_STATUS_DOT: Record<TaskStatus, string> = {
  queued: "bg-sky-400",
  running: "bg-blue-500 animate-pulse",
  waiting_interaction: "bg-amber-500",
  sleeping: "bg-purple-400",
  completed: "bg-emerald-500",
  failed: "bg-red-500",
  cancelled: "bg-zinc-500",
};

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting_interaction: "Waiting",
  sleeping: "Sleeping",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function canCancelTask(status: TaskStatus): boolean {
  return (
    status === "queued" ||
    status === "running" ||
    status === "waiting_interaction" ||
    status === "sleeping"
  );
}

export function canRetryTask(status: TaskStatus): boolean {
  return status === "failed" || status === "cancelled";
}

export function isBackgroundTask(task: TaskRecord): boolean {
  return task.unattended;
}

export function getTaskSource(task: TaskRecord): { kind: TaskSourceKind; label: string } {
  if (task.scheduleId) return { kind: "schedule", label: "Schedule" };
  const input = task.input as { proactiveRuleId?: unknown } | null;
  if (input && typeof input.proactiveRuleId === "string" && input.proactiveRuleId) {
    return { kind: "proactive", label: "Proactive" };
  }
  if (task.parentTaskId) return { kind: "subtask", label: "Subtask" };
  return { kind: "chat", label: "Chat" };
}

export function getTaskTotalTokens(runs: RunRecord[]): number {
  return runs.reduce((sum, r) => sum + (r.usage?.totalTokens ?? 0), 0);
}

export function formatSpanDuration(startIso: string, endIso: string | null): string | null {
  if (!endIso) return null;
  const ms = Date.parse(endIso) - Date.parse(startIso);
  if (Number.isNaN(ms) || ms < 0) return null;
  return formatDurationMs(ms);
}
