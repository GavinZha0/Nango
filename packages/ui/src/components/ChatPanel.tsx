import { useEffect, useRef, useState, type FormEvent } from "react";
import type { TaskStrategy } from "@nango/shared";
import { Check, Plus, Send, ShieldAlert, Wrench, X } from "lucide-react";
import type { ChatItem } from "../hooks/useNangoChat";

interface ChatPanelProps {
  connected: boolean;
  activeAgentId: string;
  running: boolean;
  items: ChatItem[];
  onSend: (text: string, strategy: TaskStrategy) => void;
  onResolveInteraction: (interactionId: string, approved: boolean) => void;
  onNewSession: () => void;
}

export function ChatPanel({
  connected,
  activeAgentId,
  running,
  items,
  onSend,
  onResolveInteraction,
  onNewSession,
}: ChatPanelProps) {
  const [input, setInput] = useState("");
  const [strategy, setStrategy] = useState<TaskStrategy>("react");
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (items.length > 0) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [items.length]);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!input.trim()) return;
    onSend(input, strategy);
    setInput("");
  }

  return (
    <aside className="flex w-[420px] flex-shrink-0 flex-col border-l border-border bg-panel">
      {/* Chat header */}
      <div className="flex h-10 items-center justify-between border-b border-border px-3">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-semibold">{activeAgentId}</span>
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
        </div>
        <button
          type="button"
          onClick={onNewSession}
          title="New session"
          className="flex items-center gap-1 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Plus className="h-3.5 w-3.5" /> New
        </button>
      </div>

      {/* Message stream */}
      <div className="flex-1 space-y-3 overflow-y-auto p-3 text-sm">
        {items.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center text-center text-xs text-muted-foreground">
            <img src="/logo.png" alt="Nango" className="mb-3 h-10 w-10 rounded-full opacity-80" />
            <p>Ask Nango anything.</p>
            <p className="mt-1 text-[11px]">
              Messages sent while running automatically steer the next step.
            </p>
          </div>
        )}

        {items.map((item) => {
          if (item.kind === "message") {
            const isUser = item.role === "user";
            return (
              <div key={item.id} className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
                <div
                  className={`max-w-[85%] whitespace-pre-wrap rounded-xl px-3.5 py-2 text-sm leading-relaxed ${
                    isUser
                      ? "bg-indigo-600 text-white"
                      : "border border-border bg-card text-card-foreground"
                  }`}
                >
                  {item.text}
                </div>
              </div>
            );
          }

          if (item.kind === "tool") {
            return (
              <details
                key={item.id}
                className="rounded-lg border border-border bg-card/70 px-3 py-2 text-xs"
              >
                <summary className="flex cursor-pointer items-center gap-1.5 font-mono text-muted-foreground">
                  <Wrench className="h-3 w-3" />
                  <span>{item.toolName}</span>
                  {item.result !== undefined && (
                    <span className={item.isError ? "text-destructive" : "text-emerald-500"}>
                      {item.isError ? "error" : "done"}
                    </span>
                  )}
                </summary>
                <pre className="mt-2 max-h-40 overflow-auto rounded bg-background/60 p-2 font-mono text-[11px]">
                  {JSON.stringify({ args: item.args, result: item.result }, null, 2)}
                </pre>
              </details>
            );
          }

          if (item.kind === "interaction") {
            return (
              <div
                key={item.id}
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs"
              >
                <div className="flex items-center gap-1.5 font-medium text-amber-400">
                  <ShieldAlert className="h-3.5 w-3.5" />
                  <span>{item.title}</span>
                </div>
                <pre className="mt-2 max-h-32 overflow-auto rounded bg-background/60 p-2 font-mono text-[11px]">
                  {JSON.stringify(item.payload, null, 2)}
                </pre>
                {item.resolved ? (
                  <p className="mt-2 text-[11px] text-muted-foreground">Decision submitted.</p>
                ) : (
                  <div className="mt-2.5 flex gap-2">
                    <button
                      type="button"
                      onClick={() => onResolveInteraction(item.interactionId, true)}
                      className="flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1 font-medium text-white hover:bg-emerald-500"
                    >
                      <Check className="h-3 w-3" /> Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => onResolveInteraction(item.interactionId, false)}
                      className="flex items-center gap-1 rounded bg-red-600/80 px-2.5 py-1 font-medium text-white hover:bg-red-500"
                    >
                      <X className="h-3 w-3" /> Reject
                    </button>
                  </div>
                )}
              </div>
            );
          }

          return (
            <div key={item.id} className="text-center text-[11px] text-muted-foreground">
              {item.text}
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      {/* Composer */}
      <form onSubmit={handleSubmit} className="border-t border-border p-3">
        <div className="flex items-center gap-2 rounded-lg border border-input bg-background px-3 py-2 focus-within:ring-2 focus-within:ring-ring/40">
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={!connected}
            placeholder={running ? "Steer active run…" : "Message Nango…"}
            className="flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={!connected || !input.trim()}
            className={`flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium text-white transition disabled:opacity-40 ${
              running ? "bg-amber-600 hover:bg-amber-500" : "bg-indigo-600 hover:bg-indigo-500"
            }`}
          >
            <Send className="h-3.5 w-3.5" />
            <span>{running ? "Steer" : "Send"}</span>
          </button>
        </div>
      </form>
    </aside>
  );
}
