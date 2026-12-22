import { useState, type ComponentProps } from "react";
import { Brain, ChevronDown } from "lucide-react";
import { cn } from "../../lib/cn";

export interface ReasoningProps extends ComponentProps<"div"> {
  isStreaming?: boolean;
  durationSec?: number;
  defaultOpen?: boolean;
}

export function Reasoning({
  isStreaming = false,
  durationSec,
  defaultOpen = false,
  className,
  children,
  ...props
}: ReasoningProps) {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? (isStreaming || defaultOpen);

  const label = isStreaming
    ? "Thinking…"
    : durationSec !== undefined
      ? `Thought for ${durationSec}s`
      : "Reasoning";

  return (
    <div
      className={cn(
        "w-full max-w-[90%] rounded-lg border border-border/70 bg-muted/30 text-xs",
        className,
      )}
      {...props}
    >
      <button
        type="button"
        onClick={() => setManualOpen(!open)}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-muted-foreground transition hover:text-foreground"
      >
        <Brain
          className={cn("h-3.5 w-3.5 shrink-0", isStreaming && "animate-pulse text-indigo-400")}
        />
        <span className="font-medium">{label}</span>
        <ChevronDown
          className={cn("ml-auto h-3.5 w-3.5 transition-transform", open && "rotate-180")}
        />
      </button>
      {open && (
        <div className="border-t border-border/60 px-3 py-2 whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-muted-foreground">
          {children}
        </div>
      )}
    </div>
  );
}
