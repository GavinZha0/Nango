import { useState, type ComponentProps } from "react";
import { CheckCircle2, ChevronDown, Loader2, Wrench, XCircle } from "lucide-react";
import { cn } from "../../lib/cn";

export type ToolState = "running" | "completed" | "error";

export interface ToolProps extends ComponentProps<"div"> {
  name: string;
  state: ToolState;
  input?: unknown;
  output?: unknown;
  durationMs?: number;
  defaultOpen?: boolean;
}

function formatJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function Tool({
  name,
  state,
  input,
  output,
  durationMs,
  defaultOpen = false,
  className,
  ...props
}: ToolProps) {
  const [open, setOpen] = useState(defaultOpen || state === "error");

  return (
    <div
      className={cn(
        "w-full max-w-[90%] overflow-hidden rounded-lg border border-border bg-card/80 text-xs",
        state === "error" && "border-destructive/40",
        className,
      )}
      {...props}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left transition hover:bg-accent/50"
      >
        <Wrench className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate font-mono font-medium text-foreground">{name}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[11px]">
          {durationMs !== undefined && (
            <span className="font-mono text-muted-foreground">{durationMs}ms</span>
          )}
          {state === "running" && (
            <span className="flex items-center gap-1 text-indigo-400">
              <Loader2 className="h-3 w-3 animate-spin" /> Running
            </span>
          )}
          {state === "completed" && (
            <span className="flex items-center gap-1 text-emerald-500">
              <CheckCircle2 className="h-3 w-3" /> Done
            </span>
          )}
          {state === "error" && (
            <span className="flex items-center gap-1 text-destructive">
              <XCircle className="h-3 w-3" /> Error
            </span>
          )}
          <ChevronDown
            className={cn(
              "h-3.5 w-3.5 text-muted-foreground transition-transform",
              open && "rotate-180",
            )}
          />
        </span>
      </button>

      {open && (
        <div className="space-y-2 border-t border-border bg-background/50 p-3">
          {input !== undefined && (
            <div>
              <div className="mb-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                Parameters
              </div>
              <pre className="max-h-40 overflow-auto rounded border border-border/60 bg-background p-2 font-mono text-[11px] text-foreground/90">
                {formatJson(input)}
              </pre>
            </div>
          )}
          {output !== undefined && (
            <div>
              <div className="mb-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                {state === "error" ? "Error" : "Result"}
              </div>
              <pre
                className={cn(
                  "max-h-48 overflow-auto rounded border border-border/60 bg-background p-2 font-mono text-[11px]",
                  state === "error" ? "text-destructive" : "text-foreground/90",
                )}
              >
                {formatJson(output)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
