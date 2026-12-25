// Three-column MCP Tool Playground: Tools list | Parameters + History Replay | Output.
import { useEffect, useMemo, useRef, useState } from "react";
import type { McpServerConfig } from "@nango/shared";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  Clock,
  Copy,
  Loader2,
  Pin,
  Play,
  Search,
  Trash2,
} from "lucide-react";
import {
  api,
  type McpDiscoveredToolDto,
  type McpServerHealthDto,
  type McpToolHistoryDto,
} from "../../lib/api";
import { useCoeditingStore } from "../../store/coediting";
import { useWorkbenchStore } from "../../store/workbench";
import { SchemaForm } from "./SchemaForm";

interface McpPlaygroundProps {
  server: McpServerConfig;
  onHealthUpdated?: (health: McpServerHealthDto) => void;
}

export function McpPlayground({ server, onHealthUpdated }: McpPlaygroundProps) {
  const selectItem = useWorkbenchStore((s) => s.selectItem);
  const setWorkspaceContext = useCoeditingStore((s) => s.setWorkspaceContext);
  const [tools, setTools] = useState<McpDiscoveredToolDto[]>([]);
  const [health, setHealth] = useState<McpServerHealthDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [selectedToolName, setSelectedToolName] = useState<string | null>(null);

  const [inputMode, setInputMode] = useState<"form" | "json" | "schema">("form");
  const [argsObj, setArgsObj] = useState<Record<string, unknown>>({});
  const [rawJson, setRawJson] = useState("{}");
  const [jsonError, setJsonError] = useState<string | null>(null);

  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState<{
    result: unknown;
    isError: boolean;
    durationMs: number;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  const [history, setHistory] = useState<McpToolHistoryDto[]>([]);
  const [recentOpen, setRecentOpen] = useState(false);
  const recentRef = useRef<HTMLDivElement>(null);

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
  }, [server.id, server.transport, onHealthUpdated]);

  const selectedTool = useMemo(
    () => tools.find((t) => t.name === selectedToolName) ?? null,
    [tools, selectedToolName],
  );

  function selectTool(toolName: string) {
    setSelectedToolName(toolName);
    setArgsObj({});
    setRawJson("{}");
    setJsonError(null);
    setOutput(null);
  }

  // Load persisted SQLite history whenever the selected tool changes.
  useEffect(() => {
    if (!selectedTool) return;
    let active = true;
    void api
      .listMcpHistory(server.id, selectedTool.name)
      .then((res) => {
        if (active) setHistory(res.items);
      })
      .catch(() => {
        if (active) setHistory([]);
      });
    return () => {
      active = false;
    };
  }, [server.id, selectedTool]);

  // Share active tool context with right-panel chatbot.
  useEffect(() => {
    setWorkspaceContext({
      view: "mcp-playground",
      resourceType: "mcp",
      resourceId: server.id,
      draft: {
        serverId: server.id,
        toolName: selectedTool?.name ?? null,
        args: argsObj,
      },
    });
  }, [server.id, selectedTool?.name, argsObj, setWorkspaceContext]);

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

  async function handleRun() {
    if (!selectedTool) return;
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
    setRunning(true);
    try {
      const res = await api.invokeMcpTool({
        serverId: server.id,
        toolName: selectedTool.name,
        args: payloadArgs,
      });
      setOutput({ result: res.result, isError: res.isError, durationMs: res.durationMs });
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
      {/* Top Bar */}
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
            {server.group?.trim() || "Default"}
          </span>
          <span className="text-muted-foreground/50">/</span>
          <span className="truncate font-medium text-foreground">{server.id}</span>
          {selectedTool && (
            <>
              <span className="text-muted-foreground/50">/</span>
              <span className="truncate font-semibold text-foreground">{selectedTool.rawName}</span>
            </>
          )}
        </div>

        {/* Recent execution history dropdown */}
        <div ref={recentRef} className="relative shrink-0">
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
                          {item.durationMs}ms · {new Date(item.createdAt).toLocaleTimeString()}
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
        </div>
      </div>

      {health?.status === "error" && health.lastError && (
        <div className="border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-xs text-destructive">
          {health.lastError}
        </div>
      )}

      {/* Three-Column Workspace (3 : 3 : 4) */}
      <div className="grid min-h-0 flex-1 grid-cols-10 divide-x divide-border">
        {/* Column 1: Tools List (3/10) */}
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
                      <span className="truncate font-mono text-xs font-medium">{t.rawName}</span>
                      {t.isWrite && (
                        <span className="rounded bg-amber-500/20 px-1 text-[9px] text-amber-400">
                          write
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

        {/* Column 2: Parameters (3/10) */}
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

        {/* Column 3: Result Output (4/10) */}
        <section className="col-span-4 flex min-h-0 flex-col">
          <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3">
            <div className="flex items-center gap-2 text-xs font-medium">
              <span>Output</span>
              {output?.isError && (
                <span className="rounded bg-destructive/15 px-1.5 py-0.5 font-mono text-[10px] text-destructive">
                  Error
                </span>
              )}
            </div>
            {output && (
              <div className="flex items-center gap-2">
                <span className="font-mono text-[11px] text-muted-foreground">
                  {formattedBytes} · {output.durationMs}ms
                </span>
                <button
                  type="button"
                  onClick={handleCopyOutput}
                  className="flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[11px] hover:bg-accent"
                >
                  {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  <span>Copy</span>
                </button>
              </div>
            )}
          </div>
          <div className="flex-1 overflow-auto p-3">
            {!output ? (
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                Run a tool to inspect output
              </div>
            ) : (
              <pre
                className={`whitespace-pre-wrap break-words rounded-lg border p-3 font-mono text-[11px] leading-relaxed ${
                  output.isError
                    ? "border-destructive/40 bg-destructive/10 text-destructive"
                    : "border-border bg-card text-foreground"
                }`}
              >
                {formattedOutput}
              </pre>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}
