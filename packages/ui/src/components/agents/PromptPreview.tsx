import type { AgentPromptPreviewDto } from "@nango/shared";
// Composed system/turn prompt preview panel for the Built-in Agent Editor.
import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { api } from "../../lib/api";

interface PromptPreviewProps {
  agentId: string;
  isDirty?: boolean;
}

export function PromptPreview({ agentId, isDirty }: PromptPreviewProps) {
  const [data, setData] = useState<AgentPromptPreviewDto | null>(null);
  const [phaseByAgent, setPhaseByAgent] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"blocks" | "full">("blocks");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const phase = phaseByAgent[agentId];

  useEffect(() => {
    let cancelled = false;
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    void api
      .getAgentPromptPreview(agentId, tz, phase)
      .then((res) => {
        if (cancelled) return;
        setData(res);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [agentId, phase]);

  const handleSelectPhase = (nextPhase: string) => {
    setLoading(true);
    setPhaseByAgent((prev) => ({ ...prev, [agentId]: nextPhase }));
  };

  const handleRefresh = async () => {
    setLoading(true);
    setError(null);
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
      const res = await api.getAgentPromptPreview(agentId, tz, phase);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const toggleBlock = (id: string) => {
    setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
          {data && (
            <>
              <span className="rounded bg-muted px-2 py-0.5 font-mono">
                {data.blocks.length} blocks
              </span>
              <span className="rounded bg-muted px-2 py-0.5 font-mono">
                {data.mountedTools.length} tools
              </span>
              <span className="rounded bg-muted px-2 py-0.5 font-mono">
                {data.totalChars.toLocaleString()} chars (~
                {data.totalTokenEstimate.toLocaleString()} tok)
              </span>
            </>
          )}
          {isDirty && (
            <span className="text-amber-600 dark:text-amber-400">Showing last saved config</span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {data?.availablePhases && data.availablePhases.length > 1 && (
            <div
              className="inline-flex rounded-md border border-border bg-muted/40 p-0.5"
              role="group"
              aria-label="Strategy phase"
            >
              {data.availablePhases.map((p) => {
                const active = (phase ?? data.phase) === p;
                return (
                  <button
                    key={p}
                    type="button"
                    onClick={() => handleSelectPhase(p)}
                    className={`rounded px-2 py-0.5 text-[11px] font-medium capitalize transition-colors ${
                      active
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {p}
                  </button>
                );
              })}
            </div>
          )}
          <div className="inline-flex rounded-md border border-border bg-muted/40 p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("blocks")}
              className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                viewMode === "blocks"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Blocks
            </button>
            <button
              type="button"
              onClick={() => setViewMode("full")}
              className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                viewMode === "full"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Full Text
            </button>
          </div>
          <button
            type="button"
            onClick={handleRefresh}
            disabled={loading}
            title="Refresh preview"
            className="inline-flex h-6 w-6 items-center justify-center rounded border border-border bg-background text-muted-foreground hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      {!data && loading && (
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          Loading prompt preview…
        </div>
      )}

      {data && viewMode === "blocks" && (
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1">
          {data.blocks.map((block) => {
            const isOpen = expanded[block.id] ?? true;
            return (
              <div
                key={block.id}
                className="rounded-md border border-border/70 bg-background/80 text-xs"
              >
                <button
                  type="button"
                  onClick={() => toggleBlock(block.id)}
                  className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-muted/30"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    {isOpen ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate font-mono font-medium text-foreground">
                      {block.id}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        block.placement === "system"
                          ? "bg-indigo-500/10 text-indigo-600 dark:text-indigo-400"
                          : "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                      }`}
                    >
                      {block.placement}
                    </span>
                    <span className="text-[10px] text-muted-foreground">{block.source}</span>
                    {block.truncated && (
                      <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-400">
                        truncated
                      </span>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                    {block.chars} chars · ~{block.tokenEstimate} tok
                  </span>
                </button>
                {isOpen && (
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words border-t border-border/50 bg-muted/20 p-3 font-mono text-[11px] leading-relaxed text-foreground/90">
                    {block.text}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      )}

      {data && viewMode === "full" && (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
          <div>
            <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              System Prefix (Cached)
            </div>
            <pre className="whitespace-pre-wrap break-words rounded-md border border-border/70 bg-muted/20 p-3 font-mono text-[11px] leading-relaxed">
              {data.system || "(empty)"}
            </pre>
          </div>
          <div>
            <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Turn Context (Per-Turn)
            </div>
            <pre className="whitespace-pre-wrap break-words rounded-md border border-border/70 bg-muted/20 p-3 font-mono text-[11px] leading-relaxed">
              {data.turnContext || "(empty)"}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
