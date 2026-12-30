import type { McpTaskDto } from "@nango/shared";
import { useMemo, useState } from "react";
import { RefreshCw, Square } from "lucide-react";
import { api } from "../../lib/api";

export const TASK_STATUS_COLOR: Record<string, string> = {
  working: "bg-blue-500/20 text-blue-400",
  input_required: "bg-amber-500/20 text-amber-400",
  completed: "bg-emerald-500/20 text-emerald-400",
  failed: "bg-red-500/20 text-red-400",
  cancelled: "bg-zinc-500/20 text-zinc-400",
};

function isSnapshotError(snap: unknown): boolean {
  if (!snap || typeof snap !== "object") return false;
  const o = snap as {
    status?: unknown;
    isError?: unknown;
    error?: unknown;
    result?: { isError?: unknown };
  };
  return (
    o.status === "failed" || o.isError === true || Boolean(o.error) || o.result?.isError === true
  );
}

interface McpTasksTabProps {
  serverId: string;
  tasks: McpTaskDto[];
  selectedTaskId: string | null;
  loading: boolean;
  error: string | null;
  onSelectTask: (taskId: string) => void;
  onTasksChange: (updater: (prev: McpTaskDto[]) => McpTaskDto[]) => void;
  onErrorChange: (err: string | null) => void;
  onRefresh: () => Promise<void>;
}

export function McpTasksTab({
  serverId,
  tasks,
  selectedTaskId,
  loading,
  error,
  onSelectTask,
  onTasksChange,
  onErrorChange,
  onRefresh,
}: McpTasksTabProps) {
  const [taskStage, setTaskStage] = useState<"initial" | "firstStatus" | "final">("final");
  const [lookupTaskId, setLookupTaskId] = useState("");
  const [taskInputJson, setTaskInputJson] = useState("{}");

  const selectedTask = useMemo(
    () => tasks.find((t) => t.taskId === selectedTaskId) ?? null,
    [tasks, selectedTaskId],
  );

  async function handleLookupTask() {
    const tid = lookupTaskId.trim();
    if (!tid) return;
    onErrorChange(null);
    try {
      const { task } = await api.getMcpTask(serverId, tid);
      onTasksChange((prev) => [task, ...prev.filter((t) => t.taskId !== task.taskId)]);
      onSelectTask(task.taskId);
      setTaskStage("final");
      setLookupTaskId("");
    } catch (err) {
      onErrorChange(err instanceof Error ? err.message : "Task lookup failed");
    }
  }

  async function handleUpdateTask(taskId: string) {
    onErrorChange(null);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(taskInputJson || "{}") as Record<string, unknown>;
    } catch (err) {
      onErrorChange(err instanceof Error ? err.message : "Invalid input JSON");
      return;
    }
    try {
      const { task } = await api.updateMcpTask(serverId, taskId, parsed);
      onTasksChange((prev) => prev.map((t) => (t.taskId === taskId ? task : t)));
    } catch (err) {
      onErrorChange(err instanceof Error ? err.message : "Task update failed");
    }
  }

  async function handleCancelTask(taskId: string) {
    onErrorChange(null);
    try {
      const { task } = await api.cancelMcpTask(serverId, taskId);
      onTasksChange((prev) => prev.map((t) => (t.taskId === taskId ? task : t)));
    } catch (err) {
      onErrorChange(err instanceof Error ? err.message : "Task cancel failed");
    }
  }

  return (
    <div className="grid min-h-0 flex-1 grid-cols-10 divide-x divide-border">
      <section className="col-span-4 flex min-h-0 flex-col">
        <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border px-2">
          <input
            value={lookupTaskId}
            onChange={(e) => setLookupTaskId(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void handleLookupTask()}
            placeholder="Lookup taskId…"
            className="min-w-0 flex-1 rounded-md border border-border bg-card px-2 py-1 font-mono text-xs"
          />
          <button
            type="button"
            onClick={() => void handleLookupTask()}
            disabled={!lookupTaskId.trim()}
            className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent disabled:opacity-40"
          >
            Get
          </button>
          <button
            type="button"
            title="Refresh tasks"
            onClick={() => void onRefresh()}
            className="rounded-md border border-border p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
        <div className="flex-1 space-y-1 overflow-y-auto p-2 text-xs">
          {tasks.length === 0 ? (
            <p className="px-2 py-6 text-center text-muted-foreground">
              No MCP tasks tracked yet. Run an async tool or lookup a taskId.
            </p>
          ) : (
            tasks.map((t) => (
              <button
                key={t.taskId}
                type="button"
                title={t.taskId}
                onClick={() => {
                  onSelectTask(t.taskId);
                  setTaskStage("final");
                }}
                className={`w-full rounded-md px-2.5 py-2 text-left transition ${
                  selectedTaskId === t.taskId ? "bg-accent" : "hover:bg-accent/50"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono font-medium">
                    {t.toolName ? `${t.toolName} · ` : ""}
                    {t.taskId.slice(0, 12)}
                  </span>
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                      TASK_STATUS_COLOR[t.status] ?? "bg-secondary text-foreground"
                    }`}
                  >
                    {t.status}
                  </span>
                </div>
                {t.statusMessage && (
                  <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                    {t.statusMessage}
                  </p>
                )}
              </button>
            ))
          )}
        </div>
      </section>

      <section className="col-span-6 flex min-h-0 flex-col">
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3 text-xs">
          <div className="flex items-center gap-1">
            {selectedTask?.snapshots ? (
              (
                [
                  {
                    id: "initial",
                    label: "1. Initial",
                    exists: selectedTask.snapshots.initial !== undefined,
                  },
                  {
                    id: "firstStatus",
                    label: "2. First Status",
                    exists: selectedTask.snapshots.firstStatus !== undefined,
                  },
                  {
                    id: "final",
                    label: "3. Final",
                    exists: selectedTask.snapshots.final !== undefined,
                  },
                ] as const
              )
                .filter((s) => s.exists)
                .map((s) => {
                  const effectiveStage =
                    selectedTask.snapshots?.[taskStage] !== undefined
                      ? taskStage
                      : selectedTask.snapshots?.final !== undefined
                        ? "final"
                        : selectedTask.snapshots?.firstStatus !== undefined
                          ? "firstStatus"
                          : "initial";
                  const isErr = isSnapshotError(selectedTask.snapshots?.[s.id]);
                  const isActive = effectiveStage === s.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => setTaskStage(s.id)}
                      className={`rounded px-2 py-0.5 text-[11px] transition ${
                        isErr
                          ? isActive
                            ? "bg-destructive/15 font-medium text-destructive"
                            : "text-destructive hover:bg-destructive/10"
                          : isActive
                            ? "bg-accent font-medium text-foreground"
                            : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {s.label}
                    </button>
                  );
                })
            ) : (
              <span className="text-muted-foreground">1. Initial · 2. First Status · 3. Final</span>
            )}
          </div>
          {selectedTask &&
            (selectedTask.status === "working" || selectedTask.status === "input_required") && (
              <button
                type="button"
                onClick={() => void handleCancelTask(selectedTask.taskId)}
                className="flex items-center gap-1 rounded border border-destructive/40 px-2 py-0.5 text-[11px] text-destructive hover:bg-destructive/10"
              >
                <Square className="h-3 w-3" />
                <span>Cancel</span>
              </button>
            )}
        </div>
        <div className="flex-1 space-y-3 overflow-auto p-3 text-xs">
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
              {error}
            </div>
          )}
          {!selectedTask ? (
            <div className="flex h-full items-center justify-center text-muted-foreground">
              Select a task to inspect state or submit input
            </div>
          ) : (
            <>
              {selectedTask.status === "input_required" && (
                <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
                  <div className="font-medium text-amber-400">Input Required (tasks/update)</div>
                  <textarea
                    rows={5}
                    value={taskInputJson}
                    onChange={(e) => setTaskInputJson(e.target.value)}
                    className="w-full rounded-md border border-border bg-background p-2 font-mono text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => void handleUpdateTask(selectedTask.taskId)}
                    className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:opacity-90"
                  >
                    Submit Input
                  </button>
                </div>
              )}
              <pre className="whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-3 font-mono text-[11px] leading-relaxed">
                {JSON.stringify(
                  taskStage === "initial" && selectedTask.snapshots?.initial !== undefined
                    ? selectedTask.snapshots.initial
                    : taskStage === "firstStatus" &&
                        selectedTask.snapshots?.firstStatus !== undefined
                      ? selectedTask.snapshots.firstStatus
                      : (selectedTask.snapshots?.final ?? selectedTask.latest ?? selectedTask),
                  null,
                  2,
                )}
              </pre>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
