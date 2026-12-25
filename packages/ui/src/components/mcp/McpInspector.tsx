// Capability-driven multi-tab MCP Inspector (Tools, Resources, Prompts, Tasks).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { McpServerConfig, ToolGroupConfig } from "@nango/shared";
import {
  ArrowLeft,
  BicepsFlexed,
  Check,
  ChevronDown,
  Clock,
  Copy,
  FileText,
  ListChecks,
  Loader2,
  MessageSquareCode,
  Pin,
  Play,
  RefreshCw,
  Search,
  Square,
  Trash2,
  Wrench,
} from "lucide-react";
import {
  api,
  type McpDiscoveredToolDto,
  type McpServerHealthDto,
  type McpTaskDto,
  type McpToolHistoryDto,
} from "../../lib/api";
import { useCoeditingStore } from "../../store/coediting";
import { useWorkbenchStore } from "../../store/workbench";
import { McpSkillsTab } from "./McpSkillsTab";
import { SchemaForm } from "./SchemaForm";

type InspectorTab = "tools" | "resources" | "prompts" | "tasks" | "skills";

interface McpInspectorProps {
  server?: McpServerConfig;
  group?: ToolGroupConfig;
  onHealthUpdated?: (health: McpServerHealthDto) => void;
}

const TASK_STATUS_COLOR: Record<string, string> = {
  working: "bg-blue-500/20 text-blue-400",
  input_required: "bg-amber-500/20 text-amber-400",
  completed: "bg-emerald-500/20 text-emerald-400",
  failed: "bg-red-500/20 text-red-400",
  cancelled: "bg-zinc-500/20 text-zinc-400",
};

function isTerminalTaskStatus(status?: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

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

export function McpInspector({ server, group, onHealthUpdated }: McpInspectorProps) {
  const isGroupMode = Boolean(group);
  const resourceId = group ? `group:${group.id}` : (server?.id ?? "");
  const selectItem = useWorkbenchStore((s) => s.selectItem);
  const setWorkspaceContext = useCoeditingStore((s) => s.setWorkspaceContext);
  const [activeTab, setActiveTab] = useState<InspectorTab>("tools");

  const [tools, setTools] = useState<McpDiscoveredToolDto[]>([]);
  const [health, setHealth] = useState<McpServerHealthDto | null>(null);
  const [groupErrors, setGroupErrors] = useState<Array<{ serverId: string; error: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [selectedToolName, setSelectedToolName] = useState<string | null>(null);

  const [inputMode, setInputMode] = useState<"form" | "json" | "schema">("form");
  const [argsObj, setArgsObj] = useState<Record<string, unknown>>({});
  const [rawJson, setRawJson] = useState("{}");
  const [jsonError, setJsonError] = useState<string | null>(null);

  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState<{
    kind?: "result" | "task";
    taskId?: string;
    taskStatus?: string;
    result: unknown;
    isError: boolean;
    durationMs: number;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollTokenRef = useRef(0);

  const [history, setHistory] = useState<McpToolHistoryDto[]>([]);
  const [recentOpen, setRecentOpen] = useState(false);
  const recentRef = useRef<HTMLDivElement>(null);

  // Resources tab state
  const [selectedResourceUri, setSelectedResourceUri] = useState<string>("");
  const [resourceOutput, setResourceOutput] = useState<unknown>(null);
  const [resourceLoading, setResourceLoading] = useState(false);
  const [resourceError, setResourceError] = useState<string | null>(null);

  // Prompts tab state
  const [selectedPromptName, setSelectedPromptName] = useState<string | null>(null);
  const [promptArgs, setPromptArgs] = useState<Record<string, unknown>>({});
  const [promptOutput, setPromptOutput] = useState<unknown>(null);
  const [promptLoading, setPromptLoading] = useState(false);
  const [promptError, setPromptError] = useState<string | null>(null);

  // Tasks tab state
  const [tasks, setTasks] = useState<McpTaskDto[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskStage, setTaskStage] = useState<"initial" | "firstStatus" | "final">("final");
  const [lookupTaskId, setLookupTaskId] = useState("");
  const [tasksLoading, setTasksLoading] = useState(false);
  const [taskInputJson, setTaskInputJson] = useState("{}");
  const [taskActionError, setTaskActionError] = useState<string | null>(null);

  const stopPolling = useCallback(() => {
    pollTokenRef.current += 1;
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  useEffect(() => {
    if (!recentOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (recentRef.current && !recentRef.current.contains(e.target as Node)) {
        setRecentOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [recentOpen]);

  useEffect(() => {
    let active = true;
    if (group) {
      void api
        .discoverToolGroup(group.id)
        .then((res) => {
          if (!active) return;
          setTools(res.tools);
          setGroupErrors(res.errors);
          setSelectedToolName((prev) =>
            prev && res.tools.some((t) => t.name === prev) ? prev : (res.tools[0]?.name ?? null),
          );
          setLoading(false);
        })
        .catch((err) => {
          if (!active) return;
          setGroupErrors([
            {
              serverId: group.id,
              error: err instanceof Error ? err.message : "Group discovery failed",
            },
          ]);
          setTools([]);
          setLoading(false);
        });
      return () => {
        active = false;
      };
    }
    if (!server) return;
    void api
      .discoverMcpServer(server.id)
      .then((snap) => {
        if (!active) return;
        setHealth(snap.health);
        setTools(snap.tools);
        onHealthUpdated?.(snap.health);
        setSelectedToolName((prev) =>
          prev && snap.tools.some((t) => t.name === prev) ? prev : (snap.tools[0]?.name ?? null),
        );
        if (snap.health.prompts?.[0]) {
          setSelectedPromptName((prev) => prev ?? snap.health.prompts?.[0]?.name ?? null);
        }
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setHealth({
          serverId: server.id,
          transport: server.transport,
          status: "error",
          toolCount: 0,
          lastError: err instanceof Error ? err.message : "Discovery failed",
          updatedAt: new Date().toISOString(),
        });
        setTools([]);
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [server, group, onHealthUpdated]);

  const refreshTasks = useCallback(async () => {
    if (!server) return;
    setTasksLoading(true);
    setTaskActionError(null);
    try {
      const res = await api.listMcpTasks(server.id);
      setTasks(res.tasks);
      setSelectedTaskId((prev) =>
        prev && res.tasks.some((t) => t.taskId === prev) ? prev : (res.tasks[0]?.taskId ?? null),
      );
    } catch (err) {
      setTaskActionError(err instanceof Error ? err.message : "Failed to load tasks");
    } finally {
      setTasksLoading(false);
    }
  }, [server]);

  const selectedTool = useMemo(
    () => tools.find((t) => t.name === selectedToolName) ?? null,
    [tools, selectedToolName],
  );

  const selectedPrompt = useMemo(
    () => health?.prompts?.find((p) => p.name === selectedPromptName) ?? null,
    [health?.prompts, selectedPromptName],
  );

  const selectedPromptSchema = useMemo(() => {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const arg of selectedPrompt?.arguments ?? []) {
      properties[arg.name] = {
        type: "string",
        ...(arg.description ? { description: arg.description } : {}),
      };
      if (arg.required) required.push(arg.name);
    }
    return { type: "object", properties, ...(required.length ? { required } : {}) };
  }, [selectedPrompt]);

  const selectedTask = useMemo(
    () => tasks.find((t) => t.taskId === selectedTaskId) ?? null,
    [tasks, selectedTaskId],
  );

  const hasResources =
    !isGroupMode &&
    (Boolean(health?.capabilities?.resources) ||
      (health?.resources?.length ?? 0) > 0 ||
      (health?.resourceTemplates?.length ?? 0) > 0);
  const hasPrompts =
    !isGroupMode && (Boolean(health?.capabilities?.prompts) || (health?.prompts?.length ?? 0) > 0);
  const hasTasks = !isGroupMode && (Boolean(health?.supportsTasks) || tasks.length > 0);
  const hasSkills = !isGroupMode && Boolean(health?.supportsSkills);

  function selectTool(toolName: string) {
    stopPolling();
    setSelectedToolName(toolName);
    setArgsObj({});
    setRawJson("{}");
    setJsonError(null);
    setOutput(null);
  }

  useEffect(() => {
    const targetServerId = selectedTool?.serverId ?? server?.id;
    if (!selectedTool || !targetServerId) return;
    let active = true;
    void api
      .listMcpHistory(targetServerId, selectedTool.name)
      .then((res) => {
        if (active) setHistory(res.items);
      })
      .catch(() => {
        if (active) setHistory([]);
      });
    return () => {
      active = false;
    };
  }, [server?.id, selectedTool]);

  useEffect(() => {
    setWorkspaceContext({
      view: "mcp-inspector",
      resourceType: "mcp",
      resourceId,
      draft: {
        serverId: selectedTool?.serverId ?? server?.id ?? null,
        groupId: group?.id ?? null,
        tab: activeTab,
        toolName: selectedTool?.name ?? null,
        args: argsObj,
      },
    });
  }, [
    resourceId,
    server?.id,
    group?.id,
    activeTab,
    selectedTool?.name,
    selectedTool?.serverId,
    argsObj,
    setWorkspaceContext,
  ]);

  const filteredTools = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return tools;
    return tools.filter(
      (t) =>
        t.rawName.toLowerCase().includes(q) ||
        t.name.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q),
    );
  }, [tools, query]);

  function startTaskPolling(
    targetServerId: string,
    taskId: string,
    startedAt: number,
    initialDelayMs: number,
    historyId?: string,
  ) {
    stopPolling();
    const token = pollTokenRef.current;
    const tick = async () => {
      if (pollTokenRef.current !== token) return;
      try {
        const { task } = await api.getMcpTask(targetServerId, taskId);
        if (pollTokenRef.current !== token) return;
        const elapsedMs = Date.now() - startedAt;
        const latestPayload = task.latest ?? task;
        const failed = task.status === "failed";
        setTasks((prev) => [task, ...prev.filter((t) => t.taskId !== task.taskId)]);
        setOutput({
          kind: "task",
          taskId: task.taskId,
          taskStatus: task.status,
          result: latestPayload,
          isError: failed,
          durationMs: elapsedMs,
        });
        if (!isTerminalTaskStatus(task.status)) {
          pollTimerRef.current = setTimeout(() => void tick(), task.pollIntervalMs ?? 1000);
        } else if (historyId) {
          setHistory((prev) =>
            prev.map((h) =>
              h.id === historyId
                ? { ...h, result: latestPayload, isError: failed, durationMs: elapsedMs }
                : h,
            ),
          );
          void api
            .updateMcpHistory(historyId, {
              result: latestPayload,
              isError: failed,
              durationMs: elapsedMs,
            })
            .catch(() => {});
        }
      } catch {
        // Stop polling quietly if the task cannot be queried.
      }
    };
    pollTimerRef.current = setTimeout(() => void tick(), initialDelayMs);
  }

  async function handleRun() {
    const targetServerId = selectedTool?.serverId ?? server?.id;
    if (!selectedTool || !targetServerId) return;
    let payloadArgs: Record<string, unknown> = argsObj;
    if (inputMode === "json") {
      try {
        payloadArgs = JSON.parse(rawJson || "{}") as Record<string, unknown>;
        setJsonError(null);
      } catch (err) {
        setJsonError(err instanceof Error ? err.message : "Invalid JSON");
        return;
      }
    }
    stopPolling();
    const startedAt = Date.now();
    setRunning(true);
    try {
      const res = await api.invokeMcpTool({
        serverId: targetServerId,
        toolName: selectedTool.name,
        args: payloadArgs,
      });
      setOutput({
        kind: res.kind,
        taskId: res.task?.taskId,
        taskStatus: res.task?.status,
        result: res.task?.latest ?? res.result,
        isError: res.task ? res.task.status === "failed" : res.isError,
        durationMs: res.durationMs,
      });
      if (res.task) {
        setTasks((prev) => [res.task!, ...prev.filter((t) => t.taskId !== res.task!.taskId)]);
        setSelectedTaskId(res.task.taskId);
        if (!isTerminalTaskStatus(res.task.status)) {
          startTaskPolling(
            targetServerId,
            res.task.taskId,
            startedAt,
            res.task.pollIntervalMs ?? 1000,
            res.historyItem?.id,
          );
        }
      }
      if (res.historyItem) {
        setHistory((prev) => {
          const next = [res.historyItem!, ...prev.filter((h) => h.id !== res.historyItem!.id)];
          return next.sort((a, b) => Number(b.pinned) - Number(a.pinned));
        });
      }
    } catch (err) {
      setOutput({
        result: { message: err instanceof Error ? err.message : "Execution failed" },
        isError: true,
        durationMs: 0,
      });
    } finally {
      setRunning(false);
    }
  }

  async function handleReadResource(uri: string) {
    if (!server || !uri.trim()) return;
    setSelectedResourceUri(uri);
    setResourceLoading(true);
    setResourceError(null);
    try {
      const res = await api.readMcpResource(server.id, uri.trim());
      setResourceOutput(res.result);
    } catch (err) {
      setResourceError(err instanceof Error ? err.message : "Failed to read resource");
      setResourceOutput(null);
    } finally {
      setResourceLoading(false);
    }
  }

  async function handleGetPrompt() {
    if (!server || !selectedPrompt) return;
    setPromptLoading(true);
    setPromptError(null);
    try {
      const stringArgs: Record<string, string> = {};
      for (const [k, v] of Object.entries(promptArgs)) {
        if (v !== undefined && v !== "") stringArgs[k] = String(v);
      }
      const res = await api.getMcpPrompt(server.id, selectedPrompt.name, stringArgs);
      setPromptOutput(res.result);
    } catch (err) {
      setPromptError(err instanceof Error ? err.message : "Failed to render prompt");
      setPromptOutput(null);
    } finally {
      setPromptLoading(false);
    }
  }

  async function handleLookupTask() {
    const tid = lookupTaskId.trim();
    if (!server || !tid) return;
    setTaskActionError(null);
    try {
      const { task } = await api.getMcpTask(server.id, tid);
      setTasks((prev) => [task, ...prev.filter((t) => t.taskId !== task.taskId)]);
      setSelectedTaskId(task.taskId);
      setLookupTaskId("");
    } catch (err) {
      setTaskActionError(err instanceof Error ? err.message : "Task lookup failed");
    }
  }

  async function handleUpdateTask(taskId: string) {
    if (!server) return;
    setTaskActionError(null);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(taskInputJson || "{}") as Record<string, unknown>;
    } catch (err) {
      setTaskActionError(err instanceof Error ? err.message : "Invalid input JSON");
      return;
    }
    try {
      const { task } = await api.updateMcpTask(server.id, taskId, parsed);
      setTasks((prev) => prev.map((t) => (t.taskId === taskId ? task : t)));
    } catch (err) {
      setTaskActionError(err instanceof Error ? err.message : "Task update failed");
    }
  }

  async function handleCancelTask(taskId: string) {
    if (!server) return;
    setTaskActionError(null);
    try {
      const { task } = await api.cancelMcpTask(server.id, taskId);
      setTasks((prev) => prev.map((t) => (t.taskId === taskId ? task : t)));
    } catch (err) {
      setTaskActionError(err instanceof Error ? err.message : "Task cancel failed");
    }
  }

  function applyHistory(item: McpToolHistoryDto) {
    const obj = (item.args && typeof item.args === "object" ? item.args : {}) as Record<
      string,
      unknown
    >;
    setArgsObj(obj);
    setRawJson(JSON.stringify(obj, null, 2));
    setJsonError(null);
    setOutput({ result: item.result, isError: item.isError, durationMs: item.durationMs });
  }

  async function handlePin(id: string) {
    const updated = await api.toggleMcpHistoryPin(id);
    setHistory((prev) =>
      prev
        .map((h) => (h.id === id ? { ...h, pinned: updated.pinned } : h))
        .sort(
          (a, b) => Number(b.pinned) - Number(a.pinned) || b.createdAt.localeCompare(a.createdAt),
        ),
    );
  }

  async function handleDeleteHistory(id: string) {
    await api.deleteMcpHistory(id);
    setHistory((prev) => prev.filter((h) => h.id !== id));
  }

  function handleCopyOutput() {
    if (!output) return;
    const text =
      typeof output.result === "string" ? output.result : JSON.stringify(output.result, null, 2);
    void navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  const formattedOutput = output
    ? typeof output.result === "string"
      ? output.result
      : JSON.stringify(output.result, null, 2)
    : "";
  const outputBytes = output ? new TextEncoder().encode(formattedOutput).byteLength : 0;
  const formattedBytes =
    outputBytes >= 1024 ? `${(outputBytes / 1024).toFixed(1)} KB` : `${outputBytes} B`;

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
      {/* Top Bar: Breadcrumb + Capability Tabs + Recent */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-1.5 font-mono text-xs">
          <button
            type="button"
            title="Back"
            onClick={() => selectItem(null)}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          <span className="truncate text-muted-foreground">
            {group ? "Groups" : server?.group?.trim() || "Default"}
          </span>
          <span className="text-muted-foreground/50">/</span>
          <span className="truncate font-medium text-foreground">
            {group ? group.id : server?.id}
          </span>
        </div>

        {/* Capability-driven Inspector Tabs */}
        <div className="flex items-center gap-1 rounded-md border border-border p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setActiveTab("tools")}
            className={`flex items-center gap-1.5 rounded px-2.5 py-0.5 transition ${
              activeTab === "tools"
                ? "bg-accent font-medium text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Wrench className="h-3 w-3" />
            <span>Tools</span>
            <span className="font-mono text-[10px] opacity-70">{tools.length}</span>
          </button>
          {hasResources && (
            <button
              type="button"
              onClick={() => setActiveTab("resources")}
              className={`flex items-center gap-1.5 rounded px-2.5 py-0.5 transition ${
                activeTab === "resources"
                  ? "bg-accent font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <FileText className="h-3 w-3" />
              <span>Resources</span>
              <span className="font-mono text-[10px] opacity-70">
                {(health?.resources?.length ?? 0) + (health?.resourceTemplates?.length ?? 0)}
              </span>
            </button>
          )}
          {hasPrompts && (
            <button
              type="button"
              onClick={() => setActiveTab("prompts")}
              className={`flex items-center gap-1.5 rounded px-2.5 py-0.5 transition ${
                activeTab === "prompts"
                  ? "bg-accent font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <MessageSquareCode className="h-3 w-3" />
              <span>Prompts</span>
              <span className="font-mono text-[10px] opacity-70">
                {health?.prompts?.length ?? 0}
              </span>
            </button>
          )}
          {hasTasks && (
            <button
              type="button"
              onClick={() => {
                setActiveTab("tasks");
                void refreshTasks();
              }}
              className={`flex items-center gap-1.5 rounded px-2.5 py-0.5 transition ${
                activeTab === "tasks"
                  ? "bg-accent font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <ListChecks className="h-3 w-3" />
              <span>Tasks</span>
              {tasks.length > 0 && (
                <span className="font-mono text-[10px] opacity-70">{tasks.length}</span>
              )}
            </button>
          )}
          {hasSkills && (
            <button
              type="button"
              onClick={() => setActiveTab("skills")}
              className={`flex items-center gap-1.5 rounded px-2.5 py-0.5 transition ${
                activeTab === "skills"
                  ? "bg-accent font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <BicepsFlexed className="h-3 w-3" />
              <span>Skills</span>
              {typeof health?.skillCount === "number" && (
                <span className="font-mono text-[10px] opacity-70">{health.skillCount}</span>
              )}
            </button>
          )}
        </div>

        {/* Recent execution history dropdown (Tools tab) */}
        <div ref={recentRef} className="relative shrink-0">
          {activeTab === "tools" ? (
            <>
              <button
                type="button"
                disabled={!selectedTool}
                onClick={() => setRecentOpen((v) => !v)}
                className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-accent disabled:opacity-40"
              >
                <Clock className="h-3.5 w-3.5 text-muted-foreground" />
                <span>Recent</span>
                {history.length > 0 && (
                  <span className="rounded bg-secondary px-1 font-mono text-[10px]">
                    {history.length}
                  </span>
                )}
                <ChevronDown className="h-3 w-3 text-muted-foreground" />
              </button>

              {recentOpen && (
                <div className="absolute right-0 z-40 mt-1 w-80 rounded-lg border border-border bg-background p-1.5 shadow-xl">
                  {history.length === 0 ? (
                    <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                      No recent executions for this tool.
                    </div>
                  ) : (
                    <ul className="max-h-72 space-y-1 overflow-y-auto">
                      {history.map((item) => (
                        <li
                          key={item.id}
                          className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-[11px] hover:bg-accent/60"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              applyHistory(item);
                              setRecentOpen(false);
                            }}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                  item.isError ? "bg-red-400" : "bg-emerald-400"
                                }`}
                              />
                              <span className="truncate font-mono text-foreground">
                                {JSON.stringify(item.args)}
                              </span>
                            </div>
                            <div className="mt-0.5 text-[10px] text-muted-foreground">
                              {formatDuration(item.durationMs)} ·{" "}
                              {new Date(item.createdAt).toLocaleTimeString()}
                            </div>
                          </button>
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              title="Pin"
                              onClick={() => void handlePin(item.id)}
                              className={`rounded p-1 hover:bg-background ${
                                item.pinned ? "text-amber-400" : "text-muted-foreground"
                              }`}
                            >
                              <Pin className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              title="Delete"
                              onClick={() => void handleDeleteHistory(item.id)}
                              className="rounded p-1 text-muted-foreground hover:bg-background hover:text-destructive"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="w-20" />
          )}
        </div>
      </div>

      {health?.status === "error" && health.lastError && (
        <div className="border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-xs text-destructive">
          {health.lastError}
        </div>
      )}
      {isGroupMode && groupErrors.length > 0 && (
        <div className="border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-xs text-destructive">
          {groupErrors.map((e) => `${e.serverId}: ${e.error}`).join(" · ")}
        </div>
      )}

      {/* Tab 1: Tools (3 : 3 : 4) */}
      {activeTab === "tools" && (
        <div className="grid min-h-0 flex-1 grid-cols-10 divide-x divide-border">
          <section className="col-span-3 flex min-h-0 flex-col">
            <div className="flex h-9 shrink-0 items-center border-b border-border px-2">
              <div className="relative w-full">
                <Search className="pointer-events-none absolute top-1.5 left-2 h-3.5 w-3.5 text-muted-foreground" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={`Search ${tools.length} tools…`}
                  className="w-full rounded-md border border-border bg-card py-1 pr-2 pl-7 text-xs"
                />
              </div>
            </div>
            <div className="flex-1 space-y-1 overflow-y-auto p-2">
              {loading && tools.length === 0 ? (
                <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
                  <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> Loading tools…
                </div>
              ) : filteredTools.length === 0 ? (
                <p className="px-2 py-4 text-xs text-muted-foreground">No tools available.</p>
              ) : (
                filteredTools.map((t) => {
                  const active = t.name === selectedToolName;
                  const supportsTask = t.taskSupport === "optional" || t.taskSupport === "required";
                  const flags = [t.isWrite ? "W" : null, supportsTask ? "T" : null].filter(Boolean);
                  const flagTitle = [t.isWrite ? "Write" : null, supportsTask ? "Task" : null]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <button
                      key={t.name}
                      type="button"
                      onClick={() => selectTool(t.name)}
                      className={`w-full rounded-md px-2.5 py-2 text-left transition ${
                        active ? "bg-accent text-foreground" : "hover:bg-accent/50"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="truncate font-mono text-xs font-medium">
                          {isGroupMode ? t.name : t.rawName}
                        </span>
                        {flags.length > 0 && (
                          <span
                            title={flagTitle}
                            className="shrink-0 rounded bg-secondary px-1 font-mono text-[9px] text-muted-foreground"
                          >
                            {flags.join("·")}
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                        {t.description}
                      </p>
                    </button>
                  );
                })
              )}
            </div>
          </section>

          <section className="col-span-3 flex min-h-0 flex-col">
            {!selectedTool ? (
              <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                Select a tool from the left list
              </div>
            ) : (
              <>
                <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3">
                  <div className="flex rounded-md border border-border text-[11px]">
                    <button
                      type="button"
                      onClick={() => {
                        setInputMode("form");
                        try {
                          setArgsObj(JSON.parse(rawJson || "{}"));
                          setJsonError(null);
                        } catch {
                          // keep previous obj
                        }
                      }}
                      className={`px-2 py-0.5 ${inputMode === "form" ? "bg-accent font-medium" : ""}`}
                    >
                      Form
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRawJson(JSON.stringify(argsObj, null, 2));
                        setInputMode("json");
                      }}
                      className={`px-2 py-0.5 ${inputMode === "json" ? "bg-accent font-medium" : ""}`}
                    >
                      JSON
                    </button>
                    <button
                      type="button"
                      onClick={() => setInputMode("schema")}
                      className={`px-2 py-0.5 ${inputMode === "schema" ? "bg-accent font-medium" : ""}`}
                    >
                      Schema
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={running}
                    onClick={() => void handleRun()}
                    className="flex shrink-0 items-center gap-1 rounded-md bg-primary px-2.5 py-0.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                  >
                    {running ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Play className="h-3 w-3" />
                    )}
                    <span>Run</span>
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto p-3">
                  {inputMode === "form" ? (
                    <SchemaForm
                      key={selectedTool.name}
                      schema={selectedTool.inputSchema}
                      value={argsObj}
                      onChange={(next) => {
                        setArgsObj(next);
                        setRawJson(JSON.stringify(next, null, 2));
                      }}
                    />
                  ) : inputMode === "json" ? (
                    <div className="space-y-1.5">
                      <textarea
                        rows={14}
                        value={rawJson}
                        onChange={(e) => {
                          setRawJson(e.target.value);
                          setJsonError(null);
                        }}
                        className="w-full rounded-md border border-border bg-card p-2.5 font-mono text-xs"
                      />
                      {jsonError && <p className="text-xs text-destructive">{jsonError}</p>}
                    </div>
                  ) : (
                    <pre className="whitespace-pre-wrap break-words rounded-md border border-border bg-card p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
                      {JSON.stringify(selectedTool.inputSchema, null, 2)}
                    </pre>
                  )}
                </div>
              </>
            )}
          </section>

          <section className="col-span-4 flex min-h-0 flex-col">
            <div className="grid h-9 shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-2 border-b border-border px-3">
              <span
                className={`justify-self-start text-xs font-medium ${
                  output?.isError ? "text-destructive" : ""
                }`}
              >
                Output
              </span>
              <div className="flex items-center justify-center gap-1.5 justify-self-center">
                {output?.kind === "task" && output.taskId && (
                  <>
                    {output.taskStatus && (
                      <span
                        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] ${
                          TASK_STATUS_COLOR[output.taskStatus] ?? "bg-secondary text-foreground"
                        }`}
                      >
                        {output.taskStatus === "working" && (
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        )}
                        {output.taskStatus}
                      </span>
                    )}
                    {!isGroupMode && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedTaskId(output.taskId!);
                          setTaskStage("final");
                          setActiveTab("tasks");
                          void refreshTasks();
                        }}
                        className="rounded bg-blue-500/20 px-1.5 py-0.5 font-mono text-[10px] text-blue-400 hover:bg-blue-500/30"
                      >
                        Open Task →
                      </button>
                    )}
                  </>
                )}
              </div>
              <div className="flex items-center gap-2 justify-self-end">
                {output && (
                  <>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {formattedBytes} · {formatDuration(output.durationMs)}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyOutput}
                      className="flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[11px] hover:bg-accent"
                    >
                      {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      <span>Copy</span>
                    </button>
                  </>
                )}
              </div>
            </div>
            <div className="flex-1 overflow-auto p-3">
              {!output ? (
                <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                  Run a tool to inspect output
                </div>
              ) : (
                <pre className="whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-3 font-mono text-[11px] leading-relaxed text-foreground">
                  {formattedOutput}
                </pre>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Tab 2: Resources (4 : 6) */}
      {activeTab === "resources" && (
        <div className="grid min-h-0 flex-1 grid-cols-10 divide-x divide-border">
          <section className="col-span-4 flex min-h-0 flex-col">
            <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border px-2">
              <input
                value={selectedResourceUri}
                onChange={(e) => setSelectedResourceUri(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void handleReadResource(selectedResourceUri)}
                placeholder="Resource URI (click item or type URI)"
                className="min-w-0 flex-1 rounded-md border border-border bg-card px-2 py-1 font-mono text-xs"
              />
              <button
                type="button"
                disabled={resourceLoading || !selectedResourceUri.trim()}
                onClick={() => void handleReadResource(selectedResourceUri)}
                className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
              >
                Read
              </button>
            </div>
            <div className="flex-1 space-y-2 overflow-y-auto p-2 text-xs">
              {(health?.resources ?? []).map((r) => (
                <button
                  key={r.uri}
                  type="button"
                  onClick={() => void handleReadResource(r.uri)}
                  className={`w-full rounded-md px-2.5 py-2 text-left transition ${
                    selectedResourceUri === r.uri ? "bg-accent" : "hover:bg-accent/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium">{r.name || r.uri}</span>
                    {r.mimeType && (
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                        {r.mimeType}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                    {r.uri}
                  </div>
                </button>
              ))}
              {(health?.resourceTemplates ?? []).length > 0 && (
                <div className="pt-2">
                  <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    URI Templates
                  </div>
                  {(health?.resourceTemplates ?? []).map((t) => (
                    <button
                      key={t.uriTemplate}
                      type="button"
                      onClick={() => setSelectedResourceUri(t.uriTemplate)}
                      className="w-full rounded-md px-2.5 py-2 text-left hover:bg-accent/50"
                    >
                      <div className="truncate font-medium">{t.name || t.uriTemplate}</div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                        {t.uriTemplate}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </section>

          <section className="col-span-6 flex min-h-0 flex-col">
            <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3 text-xs font-medium">
              <span>Resource Content</span>
              {resourceLoading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            </div>
            <div className="flex-1 overflow-auto p-3">
              {resourceError ? (
                <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                  {resourceError}
                </div>
              ) : !resourceOutput ? (
                <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                  Select a resource or enter a URI to read
                </div>
              ) : (
                <pre className="whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-3 font-mono text-[11px] leading-relaxed">
                  {JSON.stringify(resourceOutput, null, 2)}
                </pre>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Tab 3: Prompts (3 : 3 : 4) */}
      {activeTab === "prompts" && (
        <div className="grid min-h-0 flex-1 grid-cols-10 divide-x divide-border">
          <section className="col-span-3 flex min-h-0 flex-col overflow-y-auto p-2 space-y-1">
            {(health?.prompts ?? []).map((p) => (
              <button
                key={p.name}
                type="button"
                onClick={() => {
                  setSelectedPromptName(p.name);
                  setPromptArgs({});
                  setPromptOutput(null);
                  setPromptError(null);
                }}
                className={`w-full rounded-md px-2.5 py-2 text-left text-xs transition ${
                  selectedPromptName === p.name ? "bg-accent" : "hover:bg-accent/50"
                }`}
              >
                <div className="truncate font-mono font-medium">{p.name}</div>
                {p.description && (
                  <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                    {p.description}
                  </p>
                )}
              </button>
            ))}
          </section>

          <section className="col-span-3 flex min-h-0 flex-col">
            <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3 text-xs font-medium">
              <span>Arguments</span>
              <button
                type="button"
                disabled={!selectedPrompt || promptLoading}
                onClick={() => void handleGetPrompt()}
                className="flex items-center gap-1 rounded-md bg-primary px-2.5 py-0.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
              >
                {promptLoading ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Play className="h-3 w-3" />
                )}
                <span>Render</span>
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-3">
              {selectedPrompt ? (
                <SchemaForm
                  key={selectedPrompt.name}
                  schema={selectedPromptSchema}
                  value={promptArgs}
                  onChange={setPromptArgs}
                />
              ) : (
                <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                  Select a prompt
                </div>
              )}
            </div>
          </section>

          <section className="col-span-4 flex min-h-0 flex-col">
            <div className="flex h-9 shrink-0 items-center border-b border-border px-3 text-xs font-medium">
              Rendered Messages
            </div>
            <div className="flex-1 overflow-auto p-3">
              {promptError ? (
                <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                  {promptError}
                </div>
              ) : !promptOutput ? (
                <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                  Click Render to inspect prompt messages
                </div>
              ) : (
                <pre className="whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-3 font-mono text-[11px] leading-relaxed">
                  {JSON.stringify(promptOutput, null, 2)}
                </pre>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Tab 4: Tasks (ext/tasks, 4 : 6) */}
      {activeTab === "tasks" && (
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
                onClick={() => void refreshTasks()}
                className="rounded-md border border-border p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${tasksLoading ? "animate-spin" : ""}`} />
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
                      setSelectedTaskId(t.taskId);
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
                  <span className="text-muted-foreground">
                    1. Initial · 2. First Status · 3. Final
                  </span>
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
              {taskActionError && (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
                  {taskActionError}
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
                      <div className="font-medium text-amber-400">
                        Input Required (tasks/update)
                      </div>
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
      )}
      {activeTab === "skills" && server && <McpSkillsTab serverId={server.id} />}
    </main>
  );
}
