import { useEffect, useState, type ComponentProps } from "react";
import { Brain, ChevronDown } from "lucide-react";
import { cn } from "../../lib/cn";

export interface ReasoningProps extends ComponentProps<"div"> {
  isStreaming?: boolean;
  startedAt?: number;
  durationMs?: number;
  defaultOpen?: boolean;
}

function formatSec(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  return `${sec}s`;
}

// Stays collapsed by default even during streaming to prevent layout jump.
export function Reasoning({
  isStreaming = false,
  startedAt,
  durationMs,
  defaultOpen = false,
  className,
  children,
  ...props
}: ReasoningProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!isStreaming) return;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [isStreaming]);

  const elapsedMs = isStreaming && startedAt ? Math.max(0, now - startedAt) : durationMs;
  const label = isStreaming
    ? elapsedMs !== undefined
      ? `Thinking · ${formatSec(elapsedMs)}`
      : "Thinking…"
    : elapsedMs !== undefined && elapsedMs >= 1000
      ? `Thought for ${formatSec(elapsedMs)}`
      : "Thought";

  return (
    <div
      className={cn(
        "w-full max-w-[92%] rounded-lg border border-border/70 bg-muted/30 text-xs",
        className,
      )}
      {...props}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-muted-foreground transition hover:text-foreground"
      >
        <Brain
          className={cn("h-3.5 w-3.5 shrink-0", isStreaming && "animate-pulse text-indigo-400")}
        />
        <span className="font-medium tabular-nums">{label}</span>
        <ChevronDown
          className={cn("ml-auto h-3.5 w-3.5 transition-transform", open && "rotate-180")}
        />
      </button>
      {open && (
        <div className="max-h-60 overflow-y-auto border-t border-border/60 px-3 py-2 whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-muted-foreground">
          {children}
        </div>
      )}
    </div>
  );
}
