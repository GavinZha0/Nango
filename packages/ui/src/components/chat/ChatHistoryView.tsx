import { useMemo, useState, type FormEvent } from "react";
import type { AgentDefinition, DiscoveredExternalAgent, SessionRecord } from "@nango/shared";
import { Check, ChevronDown, ChevronRight, Pencil, Search, Star, Trash2, X } from "lucide-react";

type HistoryTimeGroup = "pinned" | "today" | "yesterday" | "last7days" | "last30days" | "older";
type HistoryScope = "current" | "all";

const TIME_GROUPS: readonly HistoryTimeGroup[] = [
  "pinned",
  "today",
  "yesterday",
  "last7days",
  "last30days",
  "older",
];

const GROUP_LABELS: Record<HistoryTimeGroup, string> = {
  pinned: "Favorites",
  today: "Today",
  yesterday: "Yesterday",
  last7days: "Last 7 Days",
  last30days: "Last 30 Days",
  older: "Older",
};

function classifyTimeGroup(session: SessionRecord, nowMs: number): HistoryTimeGroup {
  if (session.pinned) return "pinned";
  const ts = Date.parse(session.updatedAt);
  if (!Number.isFinite(ts)) return "older";
  const todayStart = new Date(nowMs);
  todayStart.setHours(0, 0, 0, 0);
  const startOfToday = todayStart.getTime();
  const oneDay = 24 * 60 * 60 * 1000;
  if (ts >= startOfToday) return "today";
  if (ts >= startOfToday - oneDay) return "yesterday";
  if (ts >= startOfToday - 7 * oneDay) return "last7days";
  if (ts >= startOfToday - 30 * oneDay) return "last30days";
  return "older";
}

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

interface ChatHistoryViewProps {
  sessions: SessionRecord[];
  activeSessionId: string | null;
  activeAgentId: string;
  activeAgentName: string;
  agents: AgentDefinition[];
  externalAgents?: DiscoveredExternalAgent[];
  onRefreshSessions: (agentId?: string) => Promise<void>;
  onSelectSession: (id: string) => void;
  onUpdateSession: (
    id: string,
    patch: { title?: string | null; pinned?: boolean },
  ) => Promise<void>;
  onDeleteSession: (id: string) => Promise<void>;
}

export function ChatHistoryView({
  sessions,
  activeSessionId,
  activeAgentId,
  activeAgentName,
  agents,
  externalAgents = [],
  onRefreshSessions,
  onSelectSession,
  onUpdateSession,
  onDeleteSession,
}: ChatHistoryViewProps) {
  const [scope, setScope] = useState<HistoryScope>("current");
  const [query, setQuery] = useState("");
  const [nowMs] = useState(() => Date.now());
  const [openGroups, setOpenGroups] = useState<Set<HistoryTimeGroup>>(
    () => new Set(["pinned", "today", "yesterday", "last7days", "last30days"]),
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [confirmGroup, setConfirmGroup] = useState<HistoryTimeGroup | null>(null);

  const agentNameMap = useMemo(() => {
    const map = new Map(agents.map((a) => [a.id, a.name]));
    for (const ext of externalAgents) map.set(ext.key, ext.name);
    return map;
  }, [agents, externalAgents]);

  const filtered = useMemo(() => {
    const scoped =
      scope === "current" ? sessions.filter((s) => s.activeAgentId === activeAgentId) : sessions;
    const q = query.trim().toLowerCase();
    if (!q) return scoped;
    return scoped.filter((s) => {
      const title = (s.title ?? "").toLowerCase();
      const agentName = (agentNameMap.get(s.activeAgentId) ?? s.activeAgentId).toLowerCase();
      return title.includes(q) || agentName.includes(q) || s.id.toLowerCase().includes(q);
    });
  }, [sessions, scope, activeAgentId, query, agentNameMap]);

  const grouped = useMemo(() => {
    const buckets: Record<HistoryTimeGroup, SessionRecord[]> = {
      pinned: [],
      today: [],
      yesterday: [],
      last7days: [],
      last30days: [],
      older: [],
    };
    for (const s of filtered) {
      buckets[classifyTimeGroup(s, nowMs)].push(s);
    }
    return buckets;
  }, [filtered, nowMs]);

  function handleScopeChange(next: HistoryScope) {
    if (next === scope) return;
    setScope(next);
    setConfirmGroup(null);
    void onRefreshSessions(next === "current" ? activeAgentId : undefined);
  }

  function toggleGroup(group: HistoryTimeGroup) {
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });
  }

  function startRename(s: SessionRecord) {
    setEditingId(s.id);
    setEditTitle(s.title ?? "");
  }

  async function commitRename(e: FormEvent, id: string) {
    e.preventDefault();
    const trimmed = editTitle.trim();
    setEditingId(null);
    await onUpdateSession(id, { title: trimmed || null });
  }

  async function handleBulkDelete(group: HistoryTimeGroup) {
    const targets = grouped[group].filter((s) => !s.pinned);
    setConfirmGroup(null);
    for (const s of targets) {
      await onDeleteSession(s.id);
    }
  }

  const hasAny = TIME_GROUPS.some((g) => grouped[g].length > 0);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="space-y-2 border-b border-border p-2.5">
        <div
          role="tablist"
          aria-label="History filter"
          className="grid grid-cols-2 rounded-md border border-border bg-muted/40 p-0.5 text-xs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={scope === "current"}
            title={activeAgentName}
            onClick={() => handleScopeChange("current")}
            className={`truncate rounded px-2 py-1 font-medium transition ${
              scope === "current"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {activeAgentName}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === "all"}
            onClick={() => handleScopeChange("all")}
            className={`rounded px-2 py-1 font-medium transition ${
              scope === "all"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            All
          </button>
        </div>
        <div className="relative">
          <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search chats…"
            className="w-full rounded-md border border-border bg-background py-1.5 pr-2.5 pl-8 text-xs outline-none focus:border-ring/60"
          />
        </div>
      </div>

      <div className="flex-1 space-y-2 overflow-y-auto p-2">
        {!hasAny ? (
          <div className="py-12 text-center text-xs text-muted-foreground">
            {query.trim() ? "No matching chats." : "No chat history yet."}
          </div>
        ) : (
          TIME_GROUPS.map((group) => {
            const list = grouped[group];
            if (list.length === 0) return null;
            const expanded = openGroups.has(group);
            const Chevron = expanded ? ChevronDown : ChevronRight;

            return (
              <div key={group} className="space-y-0.5">
                <div className="flex items-center justify-between px-1.5 py-1">
                  <button
                    type="button"
                    onClick={() => toggleGroup(group)}
                    className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                  >
                    <Chevron className="h-3 w-3" />
                    <span>{GROUP_LABELS[group]}</span>
                    <span className="font-mono text-[10px] opacity-60">{list.length}</span>
                  </button>
                  {group !== "pinned" &&
                    (confirmGroup === group ? (
                      <div className="flex items-center gap-1 text-[10px]">
                        <button
                          type="button"
                          onClick={() => void handleBulkDelete(group)}
                          className="rounded bg-destructive px-1.5 py-0.5 text-white hover:bg-destructive/90"
                        >
                          Clear {list.length}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmGroup(null)}
                          className="rounded px-1 py-0.5 text-muted-foreground hover:bg-accent"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        title={`Delete all in ${GROUP_LABELS[group]}`}
                        onClick={() => setConfirmGroup(group)}
                        className="rounded p-0.5 text-muted-foreground/60 hover:bg-accent hover:text-destructive"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    ))}
                </div>

                {expanded && (
                  <div className="space-y-0.5">
                    {list.map((session) => {
                      const active = session.id === activeSessionId;
                      const agentLabel =
                        agentNameMap.get(session.activeAgentId) ?? session.activeAgentId;
                      const displayTitle =
                        session.title?.trim() || `${agentLabel} · ${session.id.slice(-4)}`;

                      if (editingId === session.id) {
                        return (
                          <form
                            key={session.id}
                            onSubmit={(e) => void commitRename(e, session.id)}
                            className="flex items-center gap-1 rounded-md border border-ring/50 bg-background px-2 py-1"
                          >
                            <input
                              autoFocus
                              value={editTitle}
                              onChange={(e) => setEditTitle(e.target.value)}
                              onKeyDown={(e) => e.key === "Escape" && setEditingId(null)}
                              className="min-w-0 flex-1 bg-transparent text-xs outline-none"
                            />
                            <button
                              type="submit"
                              title="Save"
                              className="rounded p-0.5 text-emerald-500 hover:bg-accent"
                            >
                              <Check className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              title="Cancel"
                              onClick={() => setEditingId(null)}
                              className="rounded p-0.5 text-muted-foreground hover:bg-accent"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </form>
                        );
                      }

                      return (
                        <div
                          key={session.id}
                          className={`group flex items-center gap-1.5 rounded-md px-2 py-1.5 transition ${
                            active ? "bg-accent text-foreground" : "hover:bg-accent/50"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => onSelectSession(session.id)}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="truncate text-xs font-medium">{displayTitle}</div>
                            <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-muted-foreground">
                              {scope === "all" && (
                                <>
                                  <span className="truncate">{agentLabel}</span>
                                  <span>·</span>
                                </>
                              )}
                              <span className="shrink-0 tabular-nums">
                                {formatShortTime(session.updatedAt)}
                              </span>
                            </div>
                          </button>

                          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover:opacity-100">
                            <button
                              type="button"
                              title={session.pinned ? "Unfavorite" : "Favorite"}
                              onClick={() =>
                                void onUpdateSession(session.id, { pinned: !session.pinned })
                              }
                              className={`rounded p-1 hover:bg-background ${
                                session.pinned
                                  ? "text-amber-400 opacity-100"
                                  : "text-muted-foreground"
                              }`}
                            >
                              <Star
                                className={`h-3 w-3 ${session.pinned ? "fill-amber-400" : ""}`}
                              />
                            </button>
                            <button
                              type="button"
                              title="Rename"
                              onClick={() => startRename(session)}
                              className="rounded p-1 text-muted-foreground hover:bg-background hover:text-foreground"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              title="Delete"
                              onClick={() => void onDeleteSession(session.id)}
                              className="rounded p-1 text-muted-foreground hover:bg-background hover:text-destructive"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
