import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentDefinition } from "@nango/shared";
import {
  BookMarked,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Scale,
  Star,
  Webhook,
} from "lucide-react";

export function AgentRoleIcon({ role }: { role?: string }) {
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
  return agent.role && agent.role !== "specialist" ? "System" : "Default";
}

interface AgentSelectorProps {
  agents: AgentDefinition[];
  activeAgentId: string;
  onSelect: (agent: AgentDefinition) => void;
}

export function AgentSelector({ agents, activeAgentId, onSelect }: AgentSelectorProps) {
  const [open, setOpen] = useState(false);
  const [userToggled, setUserToggled] = useState<Record<string, boolean>>({});
  const menuRef = useRef<HTMLDivElement>(null);

  const activeAgent = useMemo(
    () => agents.find((a) => a.id === activeAgentId),
    [agents, activeAgentId],
  );
  const activeGroup = activeAgent ? resolveAgentGroup(activeAgent) : "Default";

  const groups = useMemo(() => {
    const map = new Map<string, AgentDefinition[]>();
    const sorted = [...agents].sort((a, b) => a.name.localeCompare(b.name));
    for (const agent of sorted) {
      const grp = resolveAgentGroup(agent);
      const list = map.get(grp);
      if (list) list.push(agent);
      else map.set(grp, [agent]);
    }
    // Order: Default first, custom groups alphabetically, System last.
    const keys = [...map.keys()].sort((a, b) => {
      if (a === "Default") return -1;
      if (b === "Default") return 1;
      if (a === "System") return 1;
      if (b === "System") return -1;
      return a.localeCompare(b);
    });
    return keys.map((name) => ({ name, items: map.get(name)! }));
  }, [agents]);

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
    return name === activeGroup || name === "Default" || groups.length <= 2;
  }

  return (
    <div ref={menuRef} className="relative min-w-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Select agent"
        className="flex max-w-52 items-center gap-1.5 rounded-md border border-border/80 bg-background px-2 py-1 text-xs font-medium transition hover:bg-accent"
      >
        <AgentRoleIcon role={activeAgent?.role} />
        <span className="truncate">{activeAgent?.name ?? activeAgentId}</span>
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
                        {grp.items.map((agent) => {
                          const selected = agent.id === activeAgentId;
                          return (
                            <button
                              key={agent.id}
                              type="button"
                              onClick={() => {
                                onSelect(agent);
                                setOpen(false);
                              }}
                              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent ${
                                selected ? "bg-accent/60" : ""
                              }`}
                            >
                              <AgentRoleIcon role={agent.role} />
                              <div className="min-w-0 flex-1">
                                <div className="truncate font-medium">{agent.name}</div>
                                {agent.model && (
                                  <div className="truncate font-mono text-[10px] text-muted-foreground">
                                    {agent.model}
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
