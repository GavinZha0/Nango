import type { TaskBoardItem } from "@nango/shared";
import { useMemo, useState } from "react";
import { formatRelativeTime } from "../../lib/format";
import {
  TASK_STATUS_DOT,
  TASK_STATUS_LABEL,
  getTaskSource,
  isBackgroundTask,
} from "../../lib/task-meta";

type TaskScope = "background" | "all";

interface TaskListProps {
  board: TaskBoardItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

export function TaskList({ board, selectedId, onSelect }: TaskListProps) {
  const [scope, setScope] = useState<TaskScope>("background");

  const { visibleItems, childCounts, bgCount } = useMemo(() => {
    const bgItems = board.filter((b) => isBackgroundTask(b.task));
    const scoped = scope === "background" ? bgItems : board;
    const scopedIds = new Set(scoped.map((b) => b.task.id));

    const counts = new Map<string, number>();
    for (const { task } of scoped) {
      if (task.parentTaskId && scopedIds.has(task.parentTaskId)) {
        counts.set(task.parentTaskId, (counts.get(task.parentTaskId) ?? 0) + 1);
      }
    }

    const topLevel = scoped.filter(
      ({ task }) => !task.parentTaskId || !scopedIds.has(task.parentTaskId),
    );
    const bgTopIds = new Set(bgItems.map((b) => b.task.id));
    const bgTopCount = bgItems.filter(
      ({ task }) => !task.parentTaskId || !bgTopIds.has(task.parentTaskId),
    ).length;

    return {
      visibleItems: [...topLevel].reverse(),
      childCounts: counts,
      bgCount: bgTopCount,
    };
  }, [board, scope]);

  return (
    <div className="space-y-2">
      <div
        role="tablist"
        aria-label="Task filter"
        className="grid grid-cols-2 gap-1 rounded-md bg-muted/60 p-0.5 text-[11px]"
      >
        <button
          type="button"
          role="tab"
          aria-selected={scope === "background"}
          onClick={() => setScope("background")}
          className={`rounded px-2 py-1 font-medium transition ${
            scope === "background"
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          Background{bgCount > 0 ? ` (${bgCount})` : ""}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={scope === "all"}
          onClick={() => setScope("all")}
          className={`rounded px-2 py-1 font-medium transition ${
            scope === "all"
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          All{board.length > 0 ? ` (${board.length})` : ""}
        </button>
      </div>

      {visibleItems.length === 0 ? (
        <p className="px-2 py-6 text-center text-xs text-muted-foreground">
          {scope === "background" ? "No background tasks yet." : "No tasks yet."}
        </p>
      ) : (
        <div className="space-y-1">
          {visibleItems.map(({ task, pendingInteractions }) => {
            const source = getTaskSource(task);
            const subtasks = childCounts.get(task.id) ?? 0;
            return (
              <button
                key={task.id}
                type="button"
                onClick={() => onSelect(task.id)}
                className={`flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition ${
                  selectedId === task.id
                    ? "bg-accent text-foreground"
                    : "text-foreground/90 hover:bg-accent/50"
                }`}
              >
                <span
                  className={`mt-1 h-2 w-2 flex-shrink-0 rounded-full ${TASK_STATUS_DOT[task.status] ?? "bg-zinc-400"}`}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate font-medium">{task.title}</span>
                    <span className="flex-shrink-0 text-[10px] text-muted-foreground">
                      {formatRelativeTime(task.createdAt)}
                    </span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span>{TASK_STATUS_LABEL[task.status] ?? task.status}</span>
                    <span className="rounded bg-muted px-1 py-0 text-[10px]">{source.label}</span>
                    {subtasks > 0 && (
                      <span className="text-[10px]">
                        {subtasks} subtask{subtasks > 1 ? "s" : ""}
                      </span>
                    )}
                    {pendingInteractions.length > 0 && (
                      <span className="rounded bg-amber-500/15 px-1 text-[10px] text-amber-500">
                        approval
                      </span>
                    )}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
