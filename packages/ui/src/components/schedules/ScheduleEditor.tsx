// Two-column wide-screen Schedule editor (left: configuration form, right: execution history).
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  alphabeticCompare,
  type CodeflowSummaryDto,
  type ScheduleDto,
  type ScheduleIntervalUnit,
  type ScheduleTargetType,
  type TaskBoardItem,
} from "@nango/shared";
import { CalendarClock, ExternalLink, Play, RefreshCw, RotateCcw } from "lucide-react";
import { api, isUsableBuiltinAgent } from "../../lib/api";
import { fieldInputClass, generateUniqueId, useRequiredFields } from "../../lib/form";
import {
  TASK_STATUS_DOT,
  canCancelTask,
  canRetryTask,
  formatSpanDuration,
  getTaskTotalTokens,
} from "../../lib/task-meta";
import { useWorkbenchStore } from "../../store/workbench";
import { RequiredStar } from "../shared/RequiredStar";
import { ResourceEditorShell } from "../shared/ResourceEditorShell";

interface ScheduleEditorProps {
  scheduleId?: string | null;
  schedule?: ScheduleDto;
  onCancelTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => void;
}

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
  const [targetType, setTargetType] = useState<ScheduleTargetType>(
    schedule?.targetType === "codeflow" ? "codeflow" : "agent",
  );
  const [targetId, setTargetId] = useState(schedule?.targetId ?? "");
  const [codeflows, setCodeflows] = useState<CodeflowSummaryDto[]>([]);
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

  const { missingFields, setMissingFields, clearMissing } = useRequiredFields();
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

  useEffect(() => {
    void api
      .listCodeflows()
      .then((res) => setCodeflows(res.items))
      .catch(() => {});
  }, []);

  const isKnownTarget = useMemo(
    () =>
      !targetId ||
      (targetType === "codeflow"
        ? codeflows.some((c) => `${c.group}/${c.slug}` === targetId)
        : builtinAgents.some((a) => a.id === targetId) ||
          connectedExternal.some((a) => a.key === targetId)),
    [targetId, targetType, codeflows, builtinAgents, connectedExternal],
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

  function inputClass(field: string, extra = ""): string {
    return `${fieldInputClass(
      "w-full rounded-md border bg-background px-2.5 text-xs outline-none transition",
      missingFields.has(field),
    )} ${extra}`;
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
    if (targetType === "agent" && !cleanGoal) missing.add("goal");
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
    const targetScheduleId = isNew
      ? generateUniqueId(cleanName, "sched", existingIds, 50)
      : scheduleId!;
    const endIso = repeatMode === "interval" && endLocal ? localDateTimeToIso(endLocal) : null;

    setSaving(true);
    try {
      await api.saveSchedule(targetScheduleId, {
        name: cleanName,
        enabled,
        targetType,
        targetId,
        goal: cleanGoal || (targetType === "codeflow" ? `Run codeflow ${targetId}` : ""),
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
    <ResourceEditorShell
      formId="schedule-form"
      icon={<CalendarClock className="h-4 w-4 shrink-0 text-indigo-400" />}
      title={isNew ? "New Schedule" : schedule.name}
      saving={saving}
      error={error}
      onBack={() => selectItem(null)}
      actions={
        !isNew ? (
          <button
            type="button"
            disabled={runningNow}
            onClick={() => void handleRunNow()}
            className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 hover:bg-accent disabled:opacity-40"
          >
            <Play className="h-3 w-3" />
            <span>{runningNow ? "Running…" : "Run Now"}</span>
          </button>
        ) : undefined
      }
      deleteButtonTitle="Delete schedule"
      deleteDialog={
        !isNew
          ? {
              open: deleteOpen,
              title: "Delete schedule",
              description: (
                <>
                  Permanently delete <strong>{schedule?.name ?? scheduleId}</strong>? This cannot be
                  undone.
                </>
              ),
              deleting,
              onOpen: () => setDeleteOpen(true),
              onCancel: () => setDeleteOpen(false),
              onConfirm: () => void handleConfirmDelete(),
            }
          : undefined
      }
    >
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

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="block space-y-1">
            <span className="text-muted-foreground">Target Type</span>
            <select
              value={targetType}
              onChange={(e) => {
                setTargetType(e.target.value as ScheduleTargetType);
                setTargetId("");
                clearMissing("targetId");
              }}
              className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus:border-ring"
            >
              <option value="agent">Agent</option>
              <option value="codeflow">Codeflow</option>
            </select>
          </label>

          <label className="block space-y-1 sm:col-span-2">
            <span className="text-muted-foreground">
              {targetType === "codeflow" ? "Codeflow" : "Agent"}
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
              {targetType === "codeflow" ? (
                <>
                  <option value="" disabled>
                    {codeflows.length === 0
                      ? "No published codeflows available"
                      : "Select a codeflow…"}
                  </option>
                  {!isKnownTarget && <option value={targetId}>{targetId} (unavailable)</option>}
                  {codeflows.map((cf) => {
                    const key = `${cf.group}/${cf.slug}`;
                    return (
                      <option key={key} value={key}>
                        {cf.title} ({key} · v{cf.version})
                      </option>
                    );
                  })}
                </>
              ) : (
                <>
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
                </>
              )}
            </select>
            {targetType === "agent" && selectedBuiltinAgent && (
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
        </div>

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
                  onChange={(e) => setIntervalValue(Math.max(1, parseInt(e.target.value, 10) || 1))}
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
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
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
              const tokens = getTaskTotalTokens(runs);
              const duration = formatSpanDuration(task.createdAt, task.completedAt);
              const canRetry = canRetryTask(task.status);
              const canCancel = canCancelTask(task.status);

              return (
                <div
                  key={task.id}
                  className="rounded-lg border border-border/70 bg-card/70 p-3 transition hover:border-border"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${TASK_STATUS_DOT[task.status] ?? "bg-zinc-400"}`}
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
    </ResourceEditorShell>
  );
}
