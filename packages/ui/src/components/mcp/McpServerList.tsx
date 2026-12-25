// Grouped two-line MCP server list for LeftPanel with inline actions & dialogs.
import { useEffect, useMemo, useState } from "react";
import type { McpServerConfig } from "@nango/shared";
import { ChevronDown, ChevronRight, Pencil, Power, RefreshCw, Trash2 } from "lucide-react";
import { api, type McpServerHealthDto } from "../../lib/api";
import { McpServerDialog } from "./McpServerDialog";
import { McpServerInfoDialog } from "./McpServerInfoDialog";

interface McpServerListProps {
  servers: McpServerConfig[];
  selectedId: string | null;
  showAddDialog: boolean;
  onCloseAddDialog: () => void;
  onSelect: (id: string) => void;
  onChanged: () => Promise<void>;
}

const TRANSPORT_LABEL: Record<McpServerConfig["transport"], string> = {
  stdio: "STDIO",
  "streamable-http": "HTTP",
  openapi: "OpenAPI",
};

export function McpServerList({
  servers,
  selectedId,
  showAddDialog,
  onCloseAddDialog,
  onSelect,
  onChanged,
}: McpServerListProps) {
  const [healthMap, setHealthMap] = useState<Record<string, McpServerHealthDto>>({});
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [discoveringId, setDiscoveringId] = useState<string | null>(null);
  const [editingServer, setEditingServer] = useState<McpServerConfig | null>(null);
  const [infoServerId, setInfoServerId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void api
      .getMcpHealth()
      .then(({ servers: list }) => {
        if (!active) return;
        const next: Record<string, McpServerHealthDto> = {};
        for (const h of list) next[h.serverId] = h;
        setHealthMap(next);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const grouped = useMemo(() => {
    const map = new Map<string, McpServerConfig[]>();
    for (const s of servers) {
      const g = s.group?.trim() || "Default";
      const list = map.get(g) ?? [];
      list.push(s);
      map.set(g, list);
    }
    return [...map.entries()].sort(([a], [b]) =>
      a === "Default" ? -1 : b === "Default" ? 1 : a.localeCompare(b),
    );
  }, [servers]);

  const existingGroups = useMemo(
    () => [...new Set(servers.map((s) => s.group?.trim()).filter(Boolean) as string[])],
    [servers],
  );

  async function handleDiscover(serverId: string) {
    setDiscoveringId(serverId);
    try {
      const snap = await api.discoverMcpServer(serverId);
      setHealthMap((prev) => ({ ...prev, [serverId]: snap.health }));
    } finally {
      setDiscoveringId(null);
    }
  }

  async function handleToggleEnabled(server: McpServerConfig) {
    const { id, ...rest } = server;
    await api.saveMcpServer(id, { ...rest, enabled: !server.enabled });
    await onChanged();
  }

  async function handleDelete(serverId: string) {
    if (!window.confirm(`Delete MCP server "${serverId}"?`)) return;
    await api.deleteMcpServer(serverId);
    await onChanged();
  }

  return (
    <>
      {servers.length === 0 ? (
        <p className="px-2 py-6 text-center text-xs text-muted-foreground">
          No MCP servers in ~/Nango/space/config/mcp.json
        </p>
      ) : (
        <div className="space-y-2">
          {grouped.map(([groupName, items]) => {
            const isCollapsed = collapsed.has(groupName);
            return (
              <div key={groupName}>
                <button
                  type="button"
                  onClick={() =>
                    setCollapsed((prev) => {
                      const next = new Set(prev);
                      if (next.has(groupName)) next.delete(groupName);
                      else next.add(groupName);
                      return next;
                    })
                  }
                  className="flex w-full items-center gap-1 px-1.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground"
                >
                  {isCollapsed ? (
                    <ChevronRight className="h-3 w-3" />
                  ) : (
                    <ChevronDown className="h-3 w-3" />
                  )}
                  <span className="truncate">{groupName}</span>
                  <span className="ml-auto font-mono text-[10px]">{items.length}</span>
                </button>

                {!isCollapsed && (
                  <div className="mt-0.5 space-y-1">
                    {items.map((m) => {
                      const h = healthMap[m.id];
                      const active = selectedId === m.id;
                      const ver = h?.serverVersion ? `v${h.serverVersion.replace(/^v/, "")}` : "—";
                      const statusColor = !m.enabled
                        ? "bg-zinc-500"
                        : h?.status === "connected"
                          ? "bg-emerald-500"
                          : h?.status === "error"
                            ? "bg-red-500"
                            : "bg-zinc-400";

                      return (
                        <div
                          key={m.id}
                          className={`group rounded-lg px-2 py-1.5 text-xs transition ${
                            active ? "bg-accent" : "hover:bg-accent/50"
                          } ${!m.enabled ? "opacity-60" : ""}`}
                        >
                          {/* Line 1: Server name + right-aligned action icons */}
                          <div className="flex items-center justify-between gap-1">
                            <button
                              type="button"
                              onClick={() => onSelect(m.id)}
                              className="min-w-0 flex-1 truncate text-left font-medium"
                              title={m.id}
                            >
                              {m.id}
                            </button>
                            <div className="flex shrink-0 items-center gap-0.5 opacity-70 group-hover:opacity-100">
                              <button
                                type="button"
                                title="Refresh"
                                onClick={() => void handleDiscover(m.id)}
                                className="rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground"
                              >
                                <RefreshCw
                                  className={`h-3 w-3 ${discoveringId === m.id ? "animate-spin" : ""}`}
                                />
                              </button>
                              <button
                                type="button"
                                title={m.enabled ? "Disable" : "Enable"}
                                onClick={() => void handleToggleEnabled(m)}
                                className={`rounded p-1 hover:bg-background ${
                                  m.enabled ? "text-emerald-400" : "text-muted-foreground"
                                }`}
                              >
                                <Power className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                title="Edit"
                                onClick={() => setEditingServer(m)}
                                className="rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                title="Delete"
                                onClick={() => void handleDelete(m.id)}
                                className="rounded p-1 text-muted-foreground hover:bg-background hover:text-destructive"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          </div>

                          {/* Line 2: Clickable server version (opens capabilities dialog) + transport */}
                          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusColor}`} />
                            <button
                              type="button"
                              onClick={() => {
                                setInfoServerId(m.id);
                                void api
                                  .getMcpHealth()
                                  .then(({ servers: list }) => {
                                    const next: Record<string, McpServerHealthDto> = {};
                                    for (const item of list) next[item.serverId] = item;
                                    setHealthMap(next);
                                  })
                                  .catch(() => {});
                              }}
                              title="View MCP Server Capabilities"
                              className="truncate font-mono hover:text-foreground hover:underline"
                            >
                              {ver}
                            </button>
                            <span>·</span>
                            <span className="font-mono text-[10px]">
                              {TRANSPORT_LABEL[m.transport]}
                            </span>
                            {h && h.status === "connected" && (
                              <span className="ml-auto font-mono text-[10px]">
                                {h.toolCount} tools
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {(showAddDialog || editingServer) && (
        <McpServerDialog
          existing={editingServer ?? undefined}
          existingGroups={existingGroups}
          onClose={() => {
            onCloseAddDialog();
            setEditingServer(null);
          }}
          onSaved={(saved) => {
            onCloseAddDialog();
            setEditingServer(null);
            void onChanged().then(() => {
              onSelect(saved.id);
              void handleDiscover(saved.id);
            });
          }}
        />
      )}

      {infoServerId && (
        <McpServerInfoDialog
          serverId={infoServerId}
          health={healthMap[infoServerId]}
          onClose={() => setInfoServerId(null)}
        />
      )}
    </>
  );
}
