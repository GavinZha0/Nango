import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentDefinition, SessionRecord, TaskStrategy } from "@nango/shared";
import { BookMarked, Bot, Check, ChevronDown, Plus, Scale, Star, Webhook } from "lucide-react";
import type { ChatItem } from "../hooks/useNangoChat";
import {
  Confirmation,
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
  Message,
  MessageContent,
  MessageCopyButton,
  MessageResponse,
  PromptInput,
  Tool,
} from "./ai-elements";

function AgentRoleIcon({ role }: { role?: string }) {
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

interface ChatPanelProps {
  width: number;
  connected: boolean;
  agents: AgentDefinition[];
  sessions: SessionRecord[];
  sessionId: string | null;
  activeAgentId: string;
  running: boolean;
  items: ChatItem[];
  onSend: (text: string, strategy: TaskStrategy) => void;
  onResolveInteraction: (interactionId: string, approved: boolean) => void;
  onSelectAgent: (agentId: string) => void;
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
}

export function ChatPanel({
  width,
  connected,
  agents,
  sessions,
  sessionId,
  activeAgentId,
  running,
  items,
  onSend,
  onResolveInteraction,
  onSelectAgent,
  onSelectSession,
  onNewSession,
}: ChatPanelProps) {
  const [input, setInput] = useState("");
  const [strategy, setStrategy] = useState<TaskStrategy>("react");
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const agentMenuRef = useRef<HTMLDivElement>(null);

  const sortedAgents = useMemo(
    () => [...agents].sort((a, b) => a.name.localeCompare(b.name)),
    [agents],
  );
  const activeAgent = useMemo(
    () => agents.find((a) => a.id === activeAgentId),
    [agents, activeAgentId],
  );

  useEffect(() => {
    if (!agentMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (agentMenuRef.current && !agentMenuRef.current.contains(e.target as Node)) {
        setAgentMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAgentMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [agentMenuOpen]);

  function handleSubmit() {
    if (!input.trim()) return;
    onSend(input, strategy);
    setInput("");
  }

  // Trigger auto-scroll on new items or streaming delta updates.
  const lastTextLen =
    items.length > 0 && items[items.length - 1]?.kind === "message"
      ? (items[items.length - 1] as { text: string }).text.length
      : 0;
  const scrollKey = items.length * 100_000 + lastTextLen;

  return (
    <aside
      style={{ width }}
      className="flex flex-shrink-0 flex-col border-l border-border bg-panel"
    >
      {/* Chat header */}
      <div className="flex h-10 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${connected ? "bg-emerald-500" : "bg-muted-foreground/40"}`}
            title={connected ? "Connected" : "Reconnecting…"}
          />
          <div ref={agentMenuRef} className="relative min-w-0">
            <button
              type="button"
              onClick={() => setAgentMenuOpen((v) => !v)}
              aria-label="Select agent"
              className="flex max-w-44 items-center gap-1.5 rounded-md border border-border/80 bg-background px-2 py-1 text-xs font-medium hover:bg-accent"
            >
              <AgentRoleIcon role={activeAgent?.role} />
              <span className="truncate">{activeAgent?.name ?? activeAgentId}</span>
              <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
            </button>

            {agentMenuOpen && (
              <div className="absolute left-0 top-8 z-30 w-64 rounded-md border border-border bg-card py-1 shadow-lg">
                <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Agents ({sortedAgents.length})
                </div>
                {sortedAgents.length === 0 ? (
                  <div className="px-2.5 py-2 text-xs text-muted-foreground">
                    No agents configured yet.
                  </div>
                ) : (
                  <div className="max-h-64 overflow-y-auto">
                    {sortedAgents.map((agent) => {
                      const selected = agent.id === activeAgentId;
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          onClick={() => {
                            onSelectAgent(agent.id);
                            setStrategy(agent.strategy);
                            setAgentMenuOpen(false);
                          }}
                          className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent ${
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
                          {selected && <Check className="h-3.5 w-3.5 shrink-0 text-indigo-400" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
          <select
            value={strategy}
            onChange={(e) => setStrategy(e.target.value as TaskStrategy)}
            className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground outline-none"
          >
            <option value="react">react</option>
            <option value="plan_execute">plan_execute</option>
            <option value="supervisor">supervisor</option>
            <option value="router">router</option>
          </select>
          {sessions.length > 1 && (
            <select
              aria-label="Switch session"
              value={sessionId ?? ""}
              onChange={(e) => onSelectSession(e.target.value)}
              className="max-w-28 truncate rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground outline-none"
            >
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.activeAgentId} · {s.id.slice(-4)}
                </option>
              ))}
            </select>
          )}
        </div>
        <button
          type="button"
          onClick={onNewSession}
          title="New session"
          className="flex items-center gap-1 rounded px-2 py-1 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
        >
          <Plus className="h-3.5 w-3.5" /> New
        </button>
      </div>

      {/* Message stream (Vercel AI Elements) */}
      <Conversation>
        {items.length === 0 ? (
          <ConversationEmptyState
            icon={<img src="/logo.png" alt="Nango" className="h-10 w-10 rounded-full opacity-85" />}
            title="Ask Nango anything."
            description="Messages sent while running automatically steer the next step."
          />
        ) : (
          <ConversationContent autoScrollKey={scrollKey}>
            {items.map((item) => {
              if (item.kind === "message") {
                return (
                  <Message key={item.id} from={item.role}>
                    <MessageContent from={item.role}>
                      {item.role === "assistant" ? (
                        <MessageResponse isStreaming={item.streaming}>{item.text}</MessageResponse>
                      ) : (
                        item.text
                      )}
                    </MessageContent>
                    {item.role === "assistant" && !item.streaming && item.text && (
                      <MessageCopyButton text={item.text} />
                    )}
                  </Message>
                );
              }

              if (item.kind === "tool") {
                const state =
                  item.result === undefined ? "running" : item.isError ? "error" : "completed";
                return (
                  <Tool
                    key={item.id}
                    name={item.toolName}
                    state={state}
                    input={item.args}
                    output={item.result}
                    durationMs={item.durationMs}
                  />
                );
              }

              if (item.kind === "interaction") {
                return (
                  <Confirmation
                    key={item.id}
                    title={item.title}
                    kind={item.interactionKind}
                    payload={item.payload}
                    resolved={item.resolved}
                    onApprove={() => onResolveInteraction(item.interactionId, true)}
                    onReject={() => onResolveInteraction(item.interactionId, false)}
                  />
                );
              }

              return (
                <div key={item.id} className="text-center text-[11px] text-muted-foreground">
                  {item.text}
                </div>
              );
            })}
          </ConversationContent>
        )}
        <ConversationScrollButton />
      </Conversation>

      {/* Multiline PromptInput */}
      <PromptInput
        value={input}
        onChange={setInput}
        onSubmit={handleSubmit}
        disabled={!connected}
        running={running}
        placeholder={running ? "Steer active run…" : "Message Nango…"}
      />
    </aside>
  );
}
