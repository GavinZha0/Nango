import { useMemo, useState } from "react";
import {
  alphabeticCompare,
  type DiscoveredExternalAgent,
  type ExternalEndpointConfig,
  type ExternalEndpointHealth,
} from "@nango/shared";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Globe,
  MessageCircleMore,
  Pencil,
  RefreshCw,
} from "lucide-react";

const KIND_BADGE: Record<string, string> = {
  a2a: "bg-sky-500/15 text-sky-400",
  agui: "bg-emerald-500/15 text-emerald-400",
};
const OTHER_KIND_BADGE = "bg-violet-500/15 text-violet-400";

interface ExternalEndpointListProps {
  endpoints: ExternalEndpointConfig[];
  agents: DiscoveredExternalAgent[];
  healthMap: Record<string, ExternalEndpointHealth>;
  selectedId: string | null;
  onSelect: (agentKey: string) => void;
  onStartChat: (agentKey: string) => void;
  onEditEndpoint: (endpoint: ExternalEndpointConfig) => void;
  onDiscoverEndpoint: (endpointId: string) => Promise<void>;
  onAddNew: () => void;
}

export function ExternalEndpointList({
  endpoints,
  agents,
  healthMap,
  selectedId,
  onSelect,
  onStartChat,
  onEditEndpoint,
  onDiscoverEndpoint,
  onAddNew,
}: ExternalEndpointListProps) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [refreshingId, setRefreshingId] = useState<string | null>(null);

  const sortedEndpoints = useMemo(
    () => [...endpoints].sort((a, b) => alphabeticCompare(a.name ?? a.id, b.name ?? b.id)),
    [endpoints],
  );

  const agentsByEndpoint = useMemo(() => {
    const map = new Map<string, DiscoveredExternalAgent[]>();
    for (const a of agents) {
      const list = map.get(a.endpointId);
      if (list) list.push(a);
      else map.set(a.endpointId, [a]);
    }
    for (const list of map.values()) {
      list.sort((a, b) => alphabeticCompare(a.name, b.name));
    }
    return map;
  }, [agents]);

  if (endpoints.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 px-4 py-8 text-center text-xs text-muted-foreground">
        <Globe className="h-6 w-6 opacity-50" />
        <p>No external agent endpoints configured yet.</p>
        <button
          type="button"
          onClick={onAddNew}
          className="mt-1 font-medium text-foreground underline underline-offset-2 hover:text-indigo-400"
        >
          Add an endpoint
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {sortedEndpoints.map((ep) => {
        const isCollapsed = Boolean(collapsed[ep.id]);
        const Chevron = isCollapsed ? ChevronRight : ChevronDown;
        const epAgents = agentsByEndpoint.get(ep.id) ?? [];
        const health = healthMap[ep.id];
        const isError = health?.status === "error";
        const isRefreshing = refreshingId === ep.id;

        return (
          <div key={ep.id} className="rounded-lg border border-border/60 bg-background/40">
            <div className="flex items-center gap-1 px-2 py-1.5">
              <button
                type="button"
                onClick={() => setCollapsed((prev) => ({ ...prev, [ep.id]: !prev[ep.id] }))}
                className="flex min-w-0 flex-1 items-center gap-1 text-left text-xs font-medium"
              >
                <Chevron className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span
                  className={`truncate ${!ep.enabled ? "text-muted-foreground line-through" : ""}`}
                >
                  {ep.name ?? ep.id}
                </span>
                <span
                  className={`shrink-0 rounded px-1 py-0.5 font-mono text-[9px] uppercase ${KIND_BADGE[ep.kind] ?? OTHER_KIND_BADGE}`}
                >
                  {ep.kind === "rest" && ep.preset
                    ? ep.preset
                    : ep.kind === "cli" && ep.cliPreset && ep.cliPreset !== "generic"
                      ? ep.cliPreset
                      : ep.kind}
                </span>
                <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                  {epAgents.length}
                </span>
              </button>

              <button
                type="button"
                disabled={isRefreshing || !ep.enabled}
                onClick={() => {
                  setRefreshingId(ep.id);
                  void onDiscoverEndpoint(ep.id).finally(() => setRefreshingId(null));
                }}
                title="Discover agents on this endpoint"
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
              >
                <RefreshCw className={`h-3 w-3 ${isRefreshing ? "animate-spin" : ""}`} />
              </button>
              <button
                type="button"
                onClick={() => onEditEndpoint(ep)}
                title="Edit endpoint"
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <Pencil className="h-3 w-3" />
              </button>
            </div>

            {!isCollapsed && (
              <div className="border-t border-border/50 p-1">
                {isError && health?.lastError && (
                  <div className="mb-1 flex items-start gap-1.5 rounded bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive">
                    <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
                    <span className="break-words">{health.lastError}</span>
                  </div>
                )}

                {!ep.enabled ? (
                  <p className="px-2 py-1.5 text-[11px] text-muted-foreground">Disabled</p>
                ) : epAgents.length === 0 ? (
                  <p className="px-2 py-1.5 text-[11px] text-muted-foreground">
                    {isError ? "Unavailable" : "No agents discovered yet. Click refresh."}
                  </p>
                ) : (
                  <div className="space-y-0.5">
                    {epAgents.map((agent) => {
                      const active = selectedId === agent.key;
                      return (
                        <div
                          key={agent.key}
                          className={`group flex items-center gap-1 rounded-md px-2 py-1.5 text-xs transition ${
                            active ? "bg-accent text-foreground" : "hover:bg-accent/50"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => onSelect(agent.key)}
                            className="flex min-w-0 flex-1 items-start gap-2 text-left"
                          >
                            <Globe className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate font-medium">{agent.name}</span>
                                {agent.version && (
                                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                                    v{agent.version}
                                  </span>
                                )}
                              </div>
                              <div className="truncate text-[11px] text-muted-foreground">
                                {agent.description?.trim() || agent.id}
                              </div>
                            </div>
                          </button>
                          <button
                            type="button"
                            onClick={() => onStartChat(agent.key)}
                            title="Chat"
                            aria-label={`Chat with ${agent.name}`}
                            className="shrink-0 rounded-md p-1 text-muted-foreground transition hover:bg-background/80 hover:text-foreground"
                          >
                            <MessageCircleMore className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
