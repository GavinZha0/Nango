import type { TaskBoardItem } from "@nango/shared";
import {
  ArrowUpLeft,
  CalendarClock,
  Check,
  Download,
  RotateCcw,
  ShieldAlert,
  X,
} from "lucide-react";
import { formatRelativeTime } from "../../lib/format";
import {
  TASK_STATUS_DOT,
  TASK_STATUS_LABEL,
  canCancelTask,
  canRetryTask,
  formatSpanDuration,
  getTaskSource,
  getTaskTotalTokens,
} from "../../lib/task-meta";
import { useWorkbenchStore } from "../../store/workbench";

interface TaskDetailProps {
  item: TaskBoardItem;
  board: TaskBoardItem[];
  onApprove: (interactionId: string, approved: boolean) => void;
  onCancelTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => void;
}

export function TaskDetail({ item, board, onApprove, onCancelTask, onRetryTask }: TaskDetailProps) {
  const navigate = useWorkbenchStore((s) => s.navigate);
  const { task, runs, pendingInteractions } = item;

  const source = getTaskSource(task);
  const totalTokens = getTaskTotalTokens(runs);
  const duration = formatSpanDuration(task.createdAt, task.completedAt);
  const canCancel = canCancelTask(task.status);
  const canRetry = canRetryTask(task.status);
  const subtasks = board.filter((b) => b.task.parentTaskId === task.id);

  const metaParts = [
    task.agentId ? `agent: ${task.agentId}` : null,
    `strategy: ${task.strategy}`,
    duration,
    totalTokens > 0 ? `${totalTokens} tok` : null,
    formatRelativeTime(task.createdAt),
  ].filter(Boolean);

  return (
    <main className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-3xl space-y-5">
        <div className="flex items-start justify-between gap-4 border-b border-border pb-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`h-2.5 w-2.5 flex-shrink-0 rounded-full ${TASK_STATUS_DOT[task.status] ?? "bg-zinc-400"}`}
              />
              <h1 className="truncate text-lg font-semibold">{task.title}</h1>
              <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                {TASK_STATUS_LABEL[task.status] ?? task.status}
              </span>
              {task.scheduleId ? (
                <button
                  type="button"
                  onClick={() => navigate(`/schedules/${encodeURIComponent(task.scheduleId!)}`)}
                  className="inline-flex items-center gap-1 rounded bg-indigo-500/15 px-1.5 py-0.5 text-[11px] font-medium text-indigo-400 hover:bg-indigo-500/25"
                >
                  <CalendarClock className="h-3 w-3" />
                  <span>{source.label}</span>
                </button>
              ) : (
                <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                  {source.label}
                </span>
              )}
              {task.parentTaskId && (
                <button
                  type="button"
                  onClick={() => navigate(`/tasks/${encodeURIComponent(task.parentTaskId!)}`)}
                  className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <ArrowUpLeft className="h-3 w-3" />
                  <span>Parent task</span>
                </button>
              )}
            </div>
            <p className="mt-1.5 text-xs text-muted-foreground">{metaParts.join(" · ")}</p>
          </div>
          <div className="flex flex-shrink-0 items-center gap-2">
            {canCancel && (
              <button
                type="button"
                onClick={() => onCancelTask(task.id)}
                className="rounded-md border border-border px-2.5 py-1 text-xs hover:bg-accent"
              >
                Cancel
              </button>
            )}
            {canRetry && (
              <button
                type="button"
                onClick={() => onRetryTask(task.id)}
                className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-accent"
              >
                <RotateCcw className="h-3 w-3" /> Retry
              </button>
            )}
            <a
              href={`/api/sessions/${encodeURIComponent(task.sessionId)}/export`}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-accent"
            >
              <Download className="h-3 w-3" /> Export
            </a>
          </div>
        </div>

        {pendingInteractions.length > 0 && (
          <section className="space-y-3">
            {pendingInteractions.map((int) => (
              <div
                key={int.id}
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4"
              >
                <div className="flex items-center gap-2 text-sm font-medium text-amber-400">
                  <ShieldAlert className="h-4 w-4" />
                  <span>{int.title}</span>
                  <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px]">
                    {int.kind}
                  </span>
                </div>
                <pre className="mt-2 max-h-48 overflow-auto rounded bg-background/60 p-2.5 font-mono text-xs">
                  {JSON.stringify(int.payload, null, 2)}
                </pre>
                <div className="mt-3 flex gap-2">
                  <button
                    type="button"
                    onClick={() => onApprove(int.id, true)}
                    className="flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
                  >
                    <Check className="h-3.5 w-3.5" /> Approve
                  </button>
                  <button
                    type="button"
                    onClick={() => onApprove(int.id, false)}
                    className="flex items-center gap-1 rounded-md bg-red-600/80 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500"
                  >
                    <X className="h-3.5 w-3.5" /> Reject
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}

        <section className="rounded-lg border border-border bg-card p-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Goal
          </h2>
          <p className="mt-1.5 whitespace-pre-wrap text-sm">{task.goal}</p>
        </section>

        {task.plan && task.plan.length > 0 && (
          <section className="rounded-lg border border-border bg-card p-4">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Plan
            </h2>
            <ul className="mt-2 space-y-1.5">
              {task.plan.map((s) => (
                <li key={s.id} className="flex items-center justify-between text-xs">
                  <span>{s.title}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                    {s.status}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {subtasks.length > 0 && (
          <section className="rounded-lg border border-border bg-card p-4">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Subtasks ({subtasks.length})
            </h2>
            <ul className="mt-2 divide-y divide-border/60">
              {subtasks.map((child) => {
                const childTokens = getTaskTotalTokens(child.runs);
                const childDur = formatSpanDuration(child.task.createdAt, child.task.completedAt);
                return (
                  <li key={child.task.id}>
                    <button
                      type="button"
                      onClick={() => navigate(`/tasks/${encodeURIComponent(child.task.id)}`)}
                      className="flex w-full items-center justify-between gap-3 py-2 text-left text-xs transition hover:text-foreground"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span
                          className={`h-2 w-2 flex-shrink-0 rounded-full ${TASK_STATUS_DOT[child.task.status] ?? "bg-zinc-400"}`}
                        />
                        <span className="truncate font-medium">{child.task.title}</span>
                      </span>
                      <span className="flex-shrink-0 font-mono text-[11px] text-muted-foreground">
                        {[
                          TASK_STATUS_LABEL[child.task.status] ?? child.task.status,
                          childDur,
                          childTokens > 0 ? `${childTokens} tok` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {task.outcomeSummary && (
          <section className="rounded-lg border border-border bg-card p-4">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Outcome
            </h2>
            <p className="mt-1.5 whitespace-pre-wrap text-sm">{task.outcomeSummary}</p>
          </section>
        )}

        {task.error && (
          <section className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-xs text-destructive">
            {task.error}
          </section>
        )}

        {runs.length > 0 && (
          <section className="rounded-lg border border-border bg-card p-4">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Runs ({runs.length})
            </h2>
            <ul className="mt-2 divide-y divide-border/60 text-xs">
              {runs.map((run) => {
                const runDur = formatSpanDuration(run.startedAt, run.finishedAt);
                const runTok = run.usage?.totalTokens ?? 0;
                return (
                  <li key={run.id} className="flex items-center justify-between gap-3 py-1.5">
                    <span className="flex items-center gap-2">
                      <span className="font-mono text-muted-foreground">#{run.attemptNo}</span>
                      <span className="capitalize">{run.status}</span>
                      <span className="text-muted-foreground">({run.executorKind})</span>
                    </span>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {[
                        runDur,
                        runTok > 0 ? `${runTok} tok` : null,
                        formatRelativeTime(run.startedAt),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </main>
  );
}
