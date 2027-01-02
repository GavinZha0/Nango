// Grouped two-line MCP server list for LeftPanel with inline actions & dialogs.
import { useEffect, useMemo, useState } from "react";
import { alphabeticCompare, type McpServerConfig, type ToolGroupConfig } from "@nango/shared";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  Layers,
  Pencil,
  Power,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { api } from "../../lib/api";
import { useWorkbenchStore } from "../../store/workbench";
import { DeleteConfirmDialog } from "../DeleteConfirmDialog";
import { McpGroupDialog } from "./McpGroupDialog";
import { McpServerDialog } from "./McpServerDialog";
import { McpServerInfoDialog } from "./McpServerInfoDialog";

interface McpServerListProps {
  servers: McpServerConfig[];
  toolGroups: ToolGroupConfig[];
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
  toolGroups,
  selectedId,
  showAddDialog,
  onCloseAddDialog,
  onSelect,
  onChanged,
}: McpServerListProps) {
  const healthMap = useWorkbenchStore((s) => s.mcpHealth);
  const refreshMcpHealth = useWorkbenchStore((s) => s.refreshMcpHealth);
  const setMcpServerHealth = useWorkbenchStore((s) => s.setMcpServerHealth);
  const [view, setView] = useState<"servers" | "groups">("servers");
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [discoveringId, setDiscoveringId] = useState<string | null>(null);
  const [editingServer, setEditingServer] = useState<McpServerConfig | null>(null);
  const [editingGroup, setEditingGroup] = useState<ToolGroupConfig | null>(null);
  const [infoServerId, setInfoServerId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ kind: "server" | "group"; id: string } | null>(
    null,
  );
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    void refreshMcpHealth().catch(() => {});
  }, [refreshMcpHealth]);

  const grouped = useMemo(() => {
    const map = new Map<string, McpServerConfig[]>();
    for (const s of servers) {
      const g = s.group?.trim() || "Default";
      const list = map.get(g) ?? [];
      list.push(s);
      map.set(g, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => alphabeticCompare(a.id, b.id));
    }
    return [...map.entries()].sort(([a], [b]) =>
      a === "Default" ? -1 : b === "Default" ? 1 : alphabeticCompare(a, b),
    );
  }, [servers]);

  const sortedToolGroups = useMemo(
    () => [...toolGroups].sort((a, b) => alphabeticCompare(a.id, b.id)),
    [toolGroups],
  );

  const existingGroups = useMemo(
    () =>
      [...new Set(servers.map((s) => s.group?.trim()).filter(Boolean) as string[])].sort(
        alphabeticCompare,
      ),
    [servers],
  );

  async function handleDiscover(serverId: string) {
    setDiscoveringId(serverId);
    try {
      const snap = await api.discoverMcpServer(serverId);
      setMcpServerHealth(snap.health);
    } finally {
      setDiscoveringId(null);
    }
  }

  async function handleToggleEnabled(server: McpServerConfig) {
    const { id, ...rest } = server;
    await api.saveMcpServer(id, { ...rest, enabled: !server.enabled });
    await onChanged();
  }

  function handleDelete(serverId: string) {
    setDeleteTarget({ kind: "server", id: serverId });
  }

  function handleDeleteGroup(groupId: string) {
    setDeleteTarget({ kind: "group", id: groupId });
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      if (deleteTarget.kind === "server") await api.deleteMcpServer(deleteTarget.id);
      else await api.deleteToolGroup(deleteTarget.id);
      setDeleteTarget(null);
      await onChanged();
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <div className="mb-2 grid grid-cols-2 rounded-md border border-border p-0.5 text-[11px]">
        <button
          type="button"
          onClick={() => setView("servers")}
          className={`rounded py-1 font-medium transition ${
            view === "servers"
              ? "bg-accent text-foreground"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          Servers ({servers.length})
        </button>
        <button
          type="button"
          onClick={() => setView("groups")}
          className={`rounded py-1 font-medium transition ${
            view === "groups"
              ? "bg-accent text-foreground"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          Groups ({toolGroups.length})
        </button>
      </div>

      {view === "groups" ? (
        toolGroups.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs text-muted-foreground">
            No virtual tool groups yet. Click + to bundle tools for agents.
          </p>
        ) : (
          <div className="space-y-1">
            {sortedToolGroups.map((g) => {
              const totalTools = g.members.reduce(
                (sum, m) =>
                  sum +
                  (m.tools && m.tools.length > 0
                    ? m.tools.length
                    : (healthMap[m.serverId]?.toolCount ?? 0)),
                0,
              );
              const groupSelectionId = `group:${g.id}`;
              const active = selectedId === groupSelectionId;
              return (
                <div
                  key={g.id}
                  className={`group rounded-lg px-2 py-1.5 text-xs transition ${
                    active ? "bg-accent" : "hover:bg-accent/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <button
                      type="button"
                      onClick={() => onSelect(groupSelectionId)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium"
                      title={g.id}
                    >
                      <Layers className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate font-mono">{g.id}</span>
                    </button>
                    <div className="flex shrink-0 items-center gap-0.5 opacity-70 group-hover:opacity-100">
                      <button
                        type="button"
                        title="Edit"
                        onClick={() => setEditingGroup(g)}
                        className="rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground"
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        title="Delete"
                        onClick={() => void handleDeleteGroup(g.id)}
                        className="rounded p-1 text-muted-foreground hover:bg-background hover:text-destructive"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="font-mono text-[10px]">
                      {g.members.length} server{g.members.length === 1 ? "" : "s"}
                    </span>
                    <span className="ml-auto font-mono text-[10px]">
                      {totalTools} tool{totalTools === 1 ? "" : "s"}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : servers.length === 0 ? (
        <p className="px-2 py-6 text-center text-xs text-muted-foreground">
          No MCP servers in ~/Nango/space/config/mcp.json
        </p>
      ) : (
        <div className="space-y-2">
          {grouped.map(([groupName, items]) => {
            const isExpanded = expandedGroups.has(groupName);
            return (
              <div key={groupName}>
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  onClick={() =>
                    setExpandedGroups((prev) => {
                      const next = new Set(prev);
                      if (next.has(groupName)) next.delete(groupName);
                      else next.add(groupName);
                      return next;
                    })
                  }
                  className="flex w-full items-center gap-1.5 px-1.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground"
                >
                  {isExpanded ? (
                    <ChevronDown className="h-3 w-3 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3 w-3 shrink-0" />
                  )}
                  {isExpanded ? (
                    <FolderOpen className="h-3.5 w-3.5 shrink-0 text-lime-600 dark:text-lime-500" />
                  ) : (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-lime-600 dark:text-lime-500" />
                  )}
                  <span className="truncate">{groupName}</span>
                  <span className="ml-auto font-mono text-[10px]">{items.length}</span>
                </button>

                {isExpanded && (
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
                                void refreshMcpHealth().catch(() => {});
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

      {((showAddDialog && view === "servers") || editingServer) && (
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

      {((showAddDialog && view === "groups") || editingGroup) && (
        <McpGroupDialog
          existing={editingGroup ?? undefined}
          servers={servers}
          onClose={() => {
            onCloseAddDialog();
            setEditingGroup(null);
          }}
          onSaved={() => {
            onCloseAddDialog();
            setEditingGroup(null);
            void onChanged();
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

      <DeleteConfirmDialog
        open={Boolean(deleteTarget)}
        title={deleteTarget?.kind === "group" ? "Delete tool group" : "Delete MCP server"}
        description={
          <>
            Permanently delete <strong>{deleteTarget?.id}</strong>? This cannot be undone.
          </>
        }
        deleting={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </>
  );
}
