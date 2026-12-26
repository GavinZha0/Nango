import { useMemo, useState } from "react";
import type { AgentDefinition } from "@nango/shared";
import { ChevronDown, ChevronRight } from "lucide-react";
import { AgentRoleIcon } from "../chat/AgentSelector";

interface BuiltinAgentListProps {
  agents: AgentDefinition[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onCreateNew: () => void;
}

function resolveAgentGroup(agent: AgentDefinition): string {
  const explicit = agent.group?.trim();
  if (explicit) return explicit;
  return agent.role && agent.role !== "specialist" ? "System" : "Default";
}

export function BuiltinAgentList({
  agents,
  selectedId,
  onSelect,
  onCreateNew,
}: BuiltinAgentListProps) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const groups = useMemo(() => {
    const map = new Map<string, AgentDefinition[]>();
    const sorted = [...agents].sort((a, b) => a.name.localeCompare(b.name));
    for (const agent of sorted) {
      const grp = resolveAgentGroup(agent);
      const list = map.get(grp);
      if (list) list.push(agent);
      else map.set(grp, [agent]);
    }
    const keys = [...map.keys()].sort((a, b) => {
      if (a === "Default") return -1;
      if (b === "Default") return 1;
      if (a === "System") return 1;
      if (b === "System") return -1;
      return a.localeCompare(b);
    });
    return keys.map((name) => ({ name, items: map.get(name)! }));
  }, [agents]);

  if (agents.length === 0) {
    return (
      <div className="px-3 py-6 text-center text-xs text-muted-foreground">
        <p>No agents in ~/Nango/space/agents/</p>
        <button
          type="button"
          onClick={onCreateNew}
          className="mt-2 font-medium text-foreground underline underline-offset-2 hover:text-indigo-400"
        >
          Create one
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {groups.map((group) => {
        const isCollapsed = Boolean(collapsed[group.name]);
        const Chevron = isCollapsed ? ChevronRight : ChevronDown;
        return (
          <div key={group.name}>
            <button
              type="button"
              onClick={() => setCollapsed((prev) => ({ ...prev, [group.name]: !prev[group.name] }))}
              className="flex w-full items-center gap-1 rounded px-1.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground hover:bg-accent/40 hover:text-foreground"
            >
              <Chevron className="h-3 w-3 shrink-0" />
              <span className="truncate">{group.name}</span>
              <span className="ml-auto font-mono text-[10px] font-normal opacity-70">
                {group.items.length}
              </span>
            </button>

            {!isCollapsed && (
              <div className="mt-0.5 space-y-0.5">
                {group.items.map((agent) => {
                  const active = selectedId === agent.id;
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      onClick={() => onSelect(agent.id)}
                      className={`flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition ${
                        active ? "bg-accent text-foreground" : "hover:bg-accent/50"
                      }`}
                    >
                      <span className="mt-0.5 shrink-0">
                        <AgentRoleIcon role={agent.role} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium">{agent.name}</span>
                          {agent.model && (
                            <span className="ml-auto max-w-[45%] truncate font-mono text-[10px] text-muted-foreground">
                              {agent.model}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                          {agent.description?.trim() || `${agent.strategy} · ${agent.id}`}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
