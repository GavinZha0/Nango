// Two-column wide-screen Schedule editor (left: configuration form, right: execution history).
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { alphabeticCompare, type ScheduleIntervalUnit } from "@nango/shared";
import {
  ArrowLeft,
  CalendarClock,
  ExternalLink,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
} from "lucide-react";
import { api, isUsableBuiltinAgent, type ScheduleDto, type TaskBoardItem } from "../../lib/api";
import { useWorkbenchStore } from "../../store/workbench";
import { DeleteConfirmDialog } from "../DeleteConfirmDialog";

interface ScheduleEditorProps {
  scheduleId?: string | null;
  schedule?: ScheduleDto;
  onCancelTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => void;
}

const STATUS_DOT: Record<string, string> = {
  queued: "bg-sky-400",
  running: "bg-blue-500 animate-pulse",
  waiting_interaction: "bg-amber-500",
  sleeping: "bg-purple-400",
  completed: "bg-emerald-500",
  failed: "bg-red-500",
  cancelled: "bg-zinc-500",
};

function toLocalDateTimeValue(iso?: string | null): string {
  const d = iso ? new Date(iso) : new Date(Date.now() + 10 * 60_000);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function localDateTimeToIso(localVal: string): string {
  const d = new Date(localVal);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

function generateUniqueScheduleId(name: string, existing: ReadonlySet<string>): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  const base =
    slug && /^[a-z0-9]/.test(slug) ? slug : `sched-${Math.random().toString(36).slice(2, 8)}`;
  if (!existing.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const c = `${base}-${i}`;
    if (!existing.has(c)) return c;
  }
  return `sched-${Date.now().toString(36)}`;
}

function formatDuration(startIso: string, endIso: string | null): string | null {
  if (!endIso) return null;
  const ms = Date.parse(endIso) - Date.parse(startIso);
  if (Number.isNaN(ms) || ms < 0) return null;
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
}

function RequiredStar() {
  return <span className="ml-0.5 text-destructive">*</span>;
}

export function ScheduleEditor({
  scheduleId,
  schedule,
  onCancelTask,
  onRetryTask,
}: ScheduleEditorProps) {
  const {
    workspace,
    schedules,
    externalAgents,
    externalHealth,
    refreshWorkspace,
    refreshSchedules,
    refreshBoard,
    selectItem,
    navigate,
  } = useWorkbenchStore();

  const isNew = !scheduleId || !schedule;
  const browserTz = useMemo(
    () => new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    [],
  );

  const [name, setName] = useState(schedule?.name ?? "");
  const [targetId, setTargetId] = useState(schedule?.targetId ?? "");
  const [goal, setGoal] = useState(schedule?.goal ?? "");
  const [startLocal, setStartLocal] = useState(() => toLocalDateTimeValue(schedule?.startAt));
  const [repeatMode, setRepeatMode] = useState<"once" | "interval">(
    schedule?.intervalValue && schedule?.intervalUnit ? "interval" : "once",
  );
  const [intervalValue, setIntervalValue] = useState(schedule?.intervalValue ?? 1);
  const [intervalUnit, setIntervalUnit] = useState<ScheduleIntervalUnit>(
    schedule?.intervalUnit ?? "day",
  );
  const [endLocal, setEndLocal] = useState(() =>
    schedule?.endAt ? toLocalDateTimeValue(schedule.endAt) : "",
  );
  const [timezone, setTimezone] = useState(schedule?.timezone ?? browserTz);
  const [enabled, setEnabled] = useState(schedule?.enabled ?? true);

  const [missingFields, setMissingFields] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [runningNow, setRunningNow] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [history, setHistory] = useState<TaskBoardItem[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  const nameRef = useRef<HTMLInputElement>(null);
  const agentRef = useRef<HTMLSelectElement>(null);
  const goalRef = useRef<HTMLTextAreaElement>(null);
  const startRef = useRef<HTMLInputElement>(null);

  const builtinAgents = useMemo(
    () =>
      (workspace?.agents ?? [])
        .filter(isUsableBuiltinAgent)
        .sort((a, b) => alphabeticCompare(a.name, b.name)),
    [workspace?.agents],
  );
  const connectedExternal = useMemo(() => {
    const enabledEp = new Set(
      (workspace?.externalEndpoints ?? []).filter((e) => e.enabled).map((e) => e.id),
    );
    return externalAgents
      .filter(
        (a) => enabledEp.has(a.endpointId) && externalHealth[a.endpointId]?.status === "connected",
      )
      .sort((a, b) => alphabeticCompare(a.name, b.name));
  }, [workspace?.externalEndpoints, externalAgents, externalHealth]);

  const isKnownTarget = useMemo(
    () =>
      !targetId ||
      builtinAgents.some((a) => a.id === targetId) ||
      connectedExternal.some((a) => a.key === targetId),
    [targetId, builtinAgents, connectedExternal],
  );

  const selectedBuiltinAgent = useMemo(
    () => builtinAgents.find((a) => a.id === targetId),
    [builtinAgents, targetId],
  );

  const loadHistory = useCallback(async () => {
    if (!scheduleId || isNew) return;
    setLoadingHistory(true);
    try {
      const res = await api.listScheduleRuns(scheduleId);
      setHistory(res.items);
    } catch {
      // Ignore transient refresh failure.
    } finally {
      setLoadingHistory(false);
    }
  }, [scheduleId, isNew]);

  useEffect(() => {
    if (!scheduleId || isNew) return;
    let active = true;
    api
      .listScheduleRuns(scheduleId)
      .then((res) => {
        if (active) setHistory(res.items);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [scheduleId, isNew]);

  function clearMissing(field: string) {
    if (!missingFields.has(field)) return;
    setMissingFields((prev) => {
      const next = new Set(prev);
      next.delete(field);
      return next;
    });
  }

  function inputClass(field: string, extra = ""): string {
    return `w-full rounded-md border bg-background px-2.5 text-xs outline-none transition ${
      missingFields.has(field)
        ? "border-destructive ring-1 ring-destructive/40"
        : "border-input focus:border-indigo-400"
    } ${extra}`;
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const cleanName = name.trim();
    const cleanGoal = goal.trim();
    const startIso = localDateTimeToIso(startLocal);

    const missing = new Set<string>();
    if (!cleanName) missing.add("name");
    if (!targetId) missing.add("targetId");
    if (!cleanGoal) missing.add("goal");
    if (!startIso) missing.add("startAt");
    if (missing.size > 0) {
      setMissingFields(missing);
      if (missing.has("name")) nameRef.current?.focus();
      else if (missing.has("targetId")) agentRef.current?.focus();
      else if (missing.has("goal")) goalRef.current?.focus();
      else if (missing.has("startAt")) startRef.current?.focus();
      return;
    }
    if (!isKnownTarget) {
      setError("Selected agent is unavailable — please choose a usable agent.");
      agentRef.current?.focus();
      return;
    }

    const existingIds = new Set(schedules.map((s) => s.id));
    const targetScheduleId = isNew ? generateUniqueScheduleId(cleanName, existingIds) : scheduleId!;
    const endIso = repeatMode === "interval" && endLocal ? localDateTimeToIso(endLocal) : null;

    setSaving(true);
    try {
      await api.saveSchedule(targetScheduleId, {
        name: cleanName,
        enabled,
        targetType: schedule?.targetType ?? "agent",
        targetId,
        goal: cleanGoal,
        startAt: startIso,
        endAt: endIso,
        intervalValue: repeatMode === "interval" ? Math.max(1, Number(intervalValue) || 1) : null,
        intervalUnit: repeatMode === "interval" ? intervalUnit : null,
        timezone: timezone.trim() || browserTz,
      });
      await Promise.all([refreshWorkspace(), refreshSchedules()]);
      if (isNew) selectItem(targetScheduleId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save schedule");
    } finally {
      setSaving(false);
    }
  }

  async function handleRunNow() {
    if (!scheduleId || isNew) return;
    setRunningNow(true);
    setError(null);
    try {
      await api.runScheduleNow(scheduleId);
      await Promise.all([refreshSchedules(), refreshBoard(), loadHistory()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to trigger schedule");
    } finally {
      setRunningNow(false);
    }
  }

  async function handleConfirmDelete() {
    if (!scheduleId) return;
    setDeleting(true);
    try {
      await api.deleteSchedule(scheduleId);
      setDeleteOpen(false);
      await Promise.all([refreshWorkspace(), refreshSchedules()]);
      selectItem(null);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
      {/* Top Action Bar */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => selectItem(null)}
            title="Back"
            className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          <CalendarClock className="h-4 w-4 shrink-0 text-indigo-400" />
          <h1 className="truncate text-sm font-semibold">
            {isNew ? "New Schedule" : schedule.name}
          </h1>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 text-xs">
          {!isNew && (
            <button
              type="button"
              disabled={runningNow}
              onClick={() => void handleRunNow()}
              className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 hover:bg-accent disabled:opacity-40"
            >
              <Play className="h-3 w-3" />
              <span>{runningNow ? "Running…" : "Run Now"}</span>
            </button>
          )}
          <button
            type="submit"
            form="schedule-form"
            disabled={saving}
            className="flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            <Save className="h-3.5 w-3.5" />
            <span>{saving ? "Saving…" : "Save"}</span>
          </button>
          {!isNew && (
            <button
              type="button"
              onClick={() => setDeleteOpen(true)}
              title="Delete schedule"
              className="rounded-md border border-border p-1.5 text-muted-foreground hover:border-destructive/50 hover:text-destructive"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="mx-4 mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      {/* Wide-screen two-column layout: Left = Configuration (40%), Right = Execution History (60%) */}
      <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-[2fr_3fr] lg:overflow-hidden">
        {/* LEFT COLUMN — Configuration */}
        <form
          id="schedule-form"
          noValidate
          onSubmit={(e) => void handleSubmit(e)}
          className="space-y-4 overflow-y-auto border-border/60 p-5 text-xs lg:border-r"
        >
          <label className="block space-y-1">
            <span className="text-muted-foreground">
              Name
              <RequiredStar />
            </span>
            <input
              ref={nameRef}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                clearMissing("name");
              }}
              placeholder="e.g. Daily PR Summary"
              className={inputClass("name", "h-8")}
            />
          </label>

          <label className="block space-y-1">
            <span className="text-muted-foreground">
              Agent
              <RequiredStar />
            </span>
            <select
              ref={agentRef}
              value={targetId}
              onChange={(e) => {
                setTargetId(e.target.value);
                clearMissing("targetId");
              }}
              className={inputClass("targetId", "h-8")}
            >
              <option value="" disabled>
                {builtinAgents.length === 0 && connectedExternal.length === 0
                  ? "No usable agents available"
                  : "Select an agent…"}
              </option>
              {!isKnownTarget && <option value={targetId}>{targetId} (unavailable)</option>}
              {builtinAgents.length > 0 && (
                <optgroup label="Built-in">
                  {builtinAgents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </optgroup>
              )}
              {connectedExternal.length > 0 && (
                <optgroup label="External">
                  {connectedExternal.map((ext) => (
                    <option key={ext.key} value={ext.key}>
                      {ext.name} ({ext.executorKind.toUpperCase()})
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            {selectedBuiltinAgent && (
              <p className="text-[11px] text-muted-foreground">
                Approval policy:{" "}
                <span className="font-mono text-foreground">
                  {selectedBuiltinAgent.approvalMode}
                </span>
                {selectedBuiltinAgent.approvalMode === "auto"
                  ? " (high-risk write tools will pause for human approval)"
                  : " (autonomous execution within Layer 1 path jail)"}
              </p>
            )}
          </label>

          <label className="block space-y-1">
            <span className="text-muted-foreground">
              Task Description
              <RequiredStar />
            </span>
            <textarea
              ref={goalRef}
              rows={5}
              value={goal}
              onChange={(e) => {
                setGoal(e.target.value);
                clearMissing("goal");
              }}
              placeholder="Describe what the agent should do each time this schedule fires…"
              className={inputClass("goal", "resize-none py-2 leading-relaxed")}
            />
          </label>

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-muted-foreground">
                Start At
                <RequiredStar />
              </span>
              <input
                ref={startRef}
                type="datetime-local"
                value={startLocal}
                onChange={(e) => {
                  setStartLocal(e.target.value);
                  clearMissing("startAt");
                }}
                className={inputClass("startAt", "h-8 font-mono")}
              />
            </label>

            <label className="space-y-1">
              <span className="text-muted-foreground">Timezone (IANA)</span>
              <input
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
                placeholder="Asia/Shanghai"
                className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none focus:border-indigo-400"
              />
            </label>
          </div>

          <div className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3">
            <div className="flex items-center justify-between">
              <span className="font-medium text-foreground">Repeat</span>
              <div className="inline-flex rounded-md border border-border bg-background p-0.5 text-[11px]">
                {(["once", "interval"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setRepeatMode(m)}
                    className={`rounded px-2.5 py-0.5 font-medium transition ${
                      repeatMode === m
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {m === "once" ? "One-shot" : "Recurring"}
                  </button>
                ))}
              </div>
            </div>

            {repeatMode === "interval" && (
              <div className="grid grid-cols-2 gap-3 pt-1">
                <div className="flex items-center gap-1.5">
                  <span className="shrink-0 text-muted-foreground">Every</span>
                  <input
                    type="number"
                    min={1}
                    max={999}
                    value={intervalValue}
                    onChange={(e) =>
                      setIntervalValue(Math.max(1, parseInt(e.target.value, 10) || 1))
                    }
                    className="h-8 w-16 rounded-md border border-input bg-background px-2 font-mono text-xs outline-none"
                  />
                  <select
                    value={intervalUnit}
                    onChange={(e) => setIntervalUnit(e.target.value as ScheduleIntervalUnit)}
                    className="h-8 flex-1 rounded-md border border-input bg-background px-2 text-xs outline-none"
                  >
                    <option value="minute">minute(s)</option>
                    <option value="hour">hour(s)</option>
                    <option value="day">day(s)</option>
                    <option value="week">week(s)</option>
                    <option value="month">month(s)</option>
                  </select>
                </div>

                <label className="flex items-center gap-1.5">
                  <span className="shrink-0 text-muted-foreground">End</span>
                  <input
                    type="datetime-local"
                    value={endLocal}
                    onChange={(e) => setEndLocal(e.target.value)}
                    className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 font-mono text-xs outline-none"
                  />
                </label>
              </div>
            )}
          </div>

          <label className="inline-flex cursor-pointer items-center gap-2 text-muted-foreground">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <span>Enabled</span>
          </label>
        </form>

        {/* RIGHT COLUMN — Execution History */}
        <div className="flex min-h-0 flex-col lg:overflow-hidden">
          <div className="flex shrink-0 items-center justify-between border-b border-border/60 bg-muted/25 px-4 py-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Execution History ({history.length})
            </span>
            {!isNew && (
              <button
                type="button"
                disabled={loadingHistory}
                onClick={() => void loadHistory()}
                title="Refresh history"
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingHistory ? "animate-spin" : ""}`} />
              </button>
            )}
          </div>

          <div className="flex-1 space-y-2 overflow-y-auto p-4 text-xs">
            {schedule?.lastError && (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
                Last trigger note: {schedule.lastError}
              </div>
            )}

            {isNew ? (
              <p className="py-12 text-center text-muted-foreground">
                Save this schedule first to view execution history.
              </p>
            ) : history.length === 0 ? (
              <p className="py-12 text-center text-muted-foreground">
                No executions yet. Click Run Now to test immediately.
              </p>
            ) : (
              history.map(({ task, runs, pendingInteractions }) => {
                const tokens = runs.reduce((s, r) => s + (r.usage?.totalTokens ?? 0), 0);
                const duration = formatDuration(task.createdAt, task.completedAt);
                const canRetry = task.status === "failed" || task.status === "cancelled";
                const canCancel =
                  task.status === "queued" ||
                  task.status === "running" ||
                  task.status === "waiting_interaction" ||
                  task.status === "sleeping";

                return (
                  <div
                    key={task.id}
                    className="rounded-lg border border-border/70 bg-card/70 p-3 transition hover:border-border"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[task.status] ?? "bg-zinc-400"}`}
                        />
                        <span className="font-medium capitalize">{task.status}</span>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {new Date(task.createdAt).toLocaleString()}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {(duration || tokens > 0) && (
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {[duration, tokens > 0 ? `${tokens} tok` : null]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        )}
                        {pendingInteractions.length > 0 && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-500">
                            approval
                          </span>
                        )}
                        {canCancel && (
                          <button
                            type="button"
                            onClick={() => {
                              onCancelTask(task.id);
                              void loadHistory();
                            }}
                            className="rounded border border-border px-1.5 py-0.5 text-[10px] hover:bg-accent"
                          >
                            Cancel
                          </button>
                        )}
                        {canRetry && (
                          <button
                            type="button"
                            onClick={() => {
                              onRetryTask(task.id);
                              void loadHistory();
                            }}
                            className="flex items-center gap-0.5 rounded border border-border px-1.5 py-0.5 text-[10px] hover:bg-accent"
                          >
                            <RotateCcw className="h-2.5 w-2.5" /> Retry
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => navigate(`/tasks/${encodeURIComponent(task.id)}`)}
                          title="Open task detail"
                          className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          <ExternalLink className="h-3 w-3" />
                        </button>
                      </div>
                    </div>

                    {task.outcomeSummary && (
                      <p className="mt-1.5 line-clamp-3 whitespace-pre-wrap text-[11px] text-foreground/85">
                        {task.outcomeSummary}
                      </p>
                    )}
                    {task.error && (
                      <p className="mt-1.5 text-[11px] text-destructive">{task.error}</p>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      <DeleteConfirmDialog
        open={deleteOpen}
        title="Delete schedule"
        description={
          <>
            Permanently delete <strong>{schedule?.name ?? scheduleId}</strong>? This cannot be
            undone.
          </>
        }
        deleting={deleting}
        onCancel={() => setDeleteOpen(false)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </main>
  );
}
