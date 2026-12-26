import { useMemo } from "react";
import { alphabeticCompare, type AgentDefinition } from "@nango/shared";
import { MessageSquare } from "lucide-react";
import { AgentRoleIcon } from "../chat/AgentSelector";

interface BuiltinAgentListProps {
  agents: AgentDefinition[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onStartChat: (agentId: string) => void;
  onCreateNew: () => void;
}

export function BuiltinAgentList({
  agents,
  selectedId,
  onSelect,
  onStartChat,
  onCreateNew,
}: BuiltinAgentListProps) {
  const sorted = useMemo(
    () => [...agents].sort((a, b) => alphabeticCompare(a.name, b.name)),
    [agents],
  );

  if (sorted.length === 0) {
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
    <div className="space-y-0.5">
      {sorted.map((agent) => {
        const active = selectedId === agent.id;
        return (
          <div
            key={agent.id}
            className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition ${
              active ? "bg-accent text-foreground" : "hover:bg-accent/50"
            }`}
          >
            <button
              type="button"
              onClick={() => onSelect(agent.id)}
              className="flex min-w-0 flex-1 items-start gap-2 text-left"
            >
              <span className="mt-0.5 shrink-0">
                <AgentRoleIcon role={agent.role} icon={agent.icon} />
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
            <button
              type="button"
              onClick={() => onStartChat(agent.id)}
              title={`Chat with ${agent.name}`}
              aria-label={`Chat with ${agent.name}`}
              className="shrink-0 rounded-md p-1.5 text-muted-foreground transition hover:bg-background/80 hover:text-foreground"
            >
              <MessageSquare className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
