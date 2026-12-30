import { useEffect, useMemo, useRef, useState } from "react";
import {
  alphabeticCompare,
  type AgentDefinition,
  type DiscoveredExternalAgent,
  type WorkspaceAgentDto,
} from "@nango/shared";
import {
  BookMarked,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Globe,
  Scale,
  Star,
  Webhook,
} from "lucide-react";
import { isUsableBuiltinAgent } from "../../lib/api";

export function AgentRoleIcon({ role, icon }: { role?: string; icon?: string }) {
  if (icon?.trim()) {
    return (
      <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-sm leading-none">
        {icon.trim()}
      </span>
    );
  }
  switch (role) {
    case "supervisor":
      return <Star className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-500" />;
    case "tester":
      return <Webhook className="h-3.5 w-3.5 shrink-0 text-emerald-500" />;
    case "evaluator":
      return <Scale className="h-3.5 w-3.5 shrink-0 text-purple-500" />;
    case "secretary":
      return <BookMarked className="h-3.5 w-3.5 shrink-0 text-sky-500" />;
    default:
      return <Bot className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />;
  }
}

function resolveAgentGroup(agent: AgentDefinition): string {
  const explicit = agent.group?.trim();
  if (explicit) return explicit;
  return agent.role && agent.role !== "specialist" ? "System" : "Built-in";
}

interface SelectorEntry {
  id: string;
  name: string;
  group: string;
  subtitle?: string;
  role?: string;
  icon?: string;
  externalKind?: string;
}

interface AgentSelectorProps {
  agents: WorkspaceAgentDto[];
  externalAgents?: DiscoveredExternalAgent[];
  activeAgentId: string;
  onSelect: (agentId: string) => void;
}

export function AgentSelector({
  agents,
  externalAgents = [],
  activeAgentId,
  onSelect,
}: AgentSelectorProps) {
  const [open, setOpen] = useState(false);
  const [userToggled, setUserToggled] = useState<Record<string, boolean>>({});
  const menuRef = useRef<HTMLDivElement>(null);

  const allEntries = useMemo<SelectorEntry[]>(() => {
    const builtin: SelectorEntry[] = agents.filter(isUsableBuiltinAgent).map((a) => ({
      id: a.id,
      name: a.name,
      group: resolveAgentGroup(a),
      subtitle: a.model,
      role: a.role,
      icon: a.icon,
    }));
    const external: SelectorEntry[] = externalAgents.map((e) => ({
      id: e.key,
      name: e.name,
      group: e.endpointName,
      subtitle: e.executorKind.toUpperCase(),
      externalKind: e.executorKind,
    }));
    return [...builtin, ...external];
  }, [agents, externalAgents]);

  const activeEntry = useMemo(
    () => allEntries.find((a) => a.id === activeAgentId),
    [allEntries, activeAgentId],
  );
  const activeGroup = activeEntry?.group ?? "Built-in";

  const groups = useMemo(() => {
    const map = new Map<string, { items: SelectorEntry[]; external: boolean }>();
    const sorted = [...allEntries].sort((a, b) => alphabeticCompare(a.name, b.name));
    for (const entry of sorted) {
      const existing = map.get(entry.group);
      if (existing) {
        existing.items.push(entry);
      } else {
        map.set(entry.group, { items: [entry], external: Boolean(entry.externalKind) });
      }
    }
    // Order: Built-in first, custom built-in groups, external platforms, System last.
    const keys = [...map.keys()].sort((a, b) => {
      if (a === "Built-in") return -1;
      if (b === "Built-in") return 1;
      if (a === "System") return 1;
      if (b === "System") return -1;
      const aExt = map.get(a)!.external;
      const bExt = map.get(b)!.external;
      if (aExt !== bExt) return aExt ? 1 : -1;
      return alphabeticCompare(a, b);
    });
    return keys.map((name) => ({ name, items: map.get(name)!.items }));
  }, [allEntries]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function toggleGroup(name: string) {
    setUserToggled((prev) => ({ ...prev, [name]: !(prev[name] ?? isDefaultExpanded(name)) }));
  }

  function isDefaultExpanded(name: string): boolean {
    return name === activeGroup || name === "Built-in" || groups.length <= 2;
  }

  return (
    <div ref={menuRef} className="relative min-w-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Select agent"
        className="flex max-w-52 items-center gap-1.5 rounded-md border border-border/80 bg-background px-2 py-1 text-xs font-medium transition hover:bg-accent"
      >
        {activeEntry?.externalKind ? (
          <Globe className="h-3.5 w-3.5 shrink-0 text-sky-400" />
        ) : (
          <AgentRoleIcon role={activeEntry?.role} icon={activeEntry?.icon} />
        )}
        <span className="truncate">{activeEntry?.name ?? activeAgentId}</span>
        <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
      </button>

      {open && (
        <div className="absolute top-8 left-0 z-30 w-68 rounded-lg border border-border bg-card py-1 shadow-xl">
          {groups.length === 0 ? (
            <div className="px-3 py-2 text-xs text-muted-foreground">No agents configured yet.</div>
          ) : (
            <div className="max-h-80 overflow-y-auto px-1">
              {groups.map((grp) => {
                const expanded =
                  grp.name in userToggled ? userToggled[grp.name]! : isDefaultExpanded(grp.name);
                const Chevron = expanded ? ChevronDown : ChevronRight;
                return (
                  <div key={grp.name} className="mb-0.5 last:mb-0">
                    <button
                      type="button"
                      onClick={() => toggleGroup(grp.name)}
                      className="flex w-full items-center gap-1 rounded px-1.5 py-1 text-[11px] font-medium text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                    >
                      <Chevron className="h-3 w-3 shrink-0" />
                      <span className="truncate">{grp.name}</span>
                      <span className="ml-auto font-mono text-[10px] opacity-60">
                        {grp.items.length}
                      </span>
                    </button>
                    {expanded && (
                      <div className="space-y-0.5 py-0.5">
                        {grp.items.map((entry) => {
                          const selected = entry.id === activeAgentId;
                          return (
                            <button
                              key={entry.id}
                              type="button"
                              onClick={() => {
                                onSelect(entry.id);
                                setOpen(false);
                              }}
                              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent ${
                                selected ? "bg-accent/60" : ""
                              }`}
                            >
                              {entry.externalKind ? (
                                <Globe className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                              ) : (
                                <AgentRoleIcon role={entry.role} icon={entry.icon} />
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="truncate font-medium">{entry.name}</div>
                                {entry.subtitle && (
                                  <div className="truncate font-mono text-[10px] text-muted-foreground">
                                    {entry.subtitle}
                                  </div>
                                )}
                              </div>
                              {selected && (
                                <Check className="h-3.5 w-3.5 shrink-0 text-indigo-400" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
