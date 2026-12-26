import { useState, type ComponentProps } from "react";
import type { BlobRef } from "@nango/shared";
import { Check, CheckCircle2, ChevronDown, Copy, Loader2, Wrench, XCircle } from "lucide-react";
import { api } from "../../lib/api";
import { cn } from "../../lib/cn";

export type ToolState = "running" | "completed" | "error";

export interface ToolProps extends ComponentProps<"div"> {
  name: string;
  state: ToolState;
  input?: unknown;
  output?: unknown;
  blobRef?: BlobRef;
  durationMs?: number;
  defaultOpen?: boolean;
}

function formatJson(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return value;
      }
    }
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function getOutputBytes(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  return new TextEncoder().encode(formatJson(value)).byteLength;
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
}

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

export function Tool({
  name,
  state,
  input,
  output,
  blobRef,
  durationMs,
  defaultOpen = false,
  className,
  ...props
}: ToolProps) {
  const [open, setOpen] = useState(defaultOpen || state === "error");
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  const outputBytes = blobRef?.sizeBytes ?? getOutputBytes(output);

  async function handleCopyResult() {
    if (output === undefined && !blobRef) return;
    setCopying(true);
    try {
      let text: string;
      if (blobRef?.path) {
        const res = await api.getBlobText(blobRef.path);
        text = formatJson(res.content);
      } else {
        text = formatJson(output);
      }
      await navigator.clipboard.writeText(text).catch(() => {});
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } finally {
      setCopying(false);
    }
  }

  return (
    <div
      className={cn(
        "w-full max-w-[92%] overflow-hidden rounded-lg border border-border/70 bg-card/80 text-xs",
        state === "error" && "border-destructive/40",
        className,
      )}
      {...props}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left transition hover:bg-accent/50"
      >
        <Wrench className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="truncate font-mono font-medium text-foreground">{name}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[11px]">
          {(outputBytes !== undefined || durationMs !== undefined) && (
            <span className="font-mono text-muted-foreground">
              {[
                outputBytes !== undefined ? formatBytes(outputBytes) : null,
                durationMs !== undefined ? formatDuration(durationMs) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          )}
          {state === "running" && (
            <Loader2 aria-label="Running" className="h-3.5 w-3.5 animate-spin text-indigo-400" />
          )}
          {state === "completed" && (
            <CheckCircle2 aria-label="Completed" className="h-3.5 w-3.5 text-emerald-500" />
          )}
          {state === "error" && (
            <XCircle aria-label="Failed" className="h-3.5 w-3.5 text-destructive" />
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
            <pre className="max-h-40 overflow-auto rounded border border-border/60 bg-background p-2 font-mono text-[11px] text-foreground/90">
              {formatJson(input)}
            </pre>
          )}
          {output !== undefined && (
            <div>
              <div className="mb-1 flex items-center justify-between">
                <span className="text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                  {state === "error" ? "Error" : "Result"}
                </span>
                <button
                  type="button"
                  disabled={copying}
                  onClick={() => void handleCopyResult()}
                  title={blobRef ? "Copy full result" : "Copy result"}
                  aria-label="Copy result"
                  className="inline-flex items-center gap-1 rounded p-0.5 text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-50"
                >
                  {copying ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : copied ? (
                    <Check className="h-3 w-3 text-emerald-500" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                </button>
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

export interface ToolCallEntry {
  id: string;
  name: string;
  state: ToolState;
  input?: unknown;
  output?: unknown;
  blobRef?: BlobRef;
  durationMs?: number;
}

export function ToolCallGroup({ items }: { items: readonly ToolCallEntry[] }) {
  const hasError = items.some((i) => i.state === "error");
  const runningCount = items.filter((i) => i.state === "running").length;
  const totalMs = items.reduce((sum, i) => sum + (i.durationMs ?? 0), 0);
  const totalBytes = items.reduce(
    (sum, i) => sum + (i.blobRef?.sizeBytes ?? getOutputBytes(i.output) ?? 0),
    0,
  );
  const [open, setOpen] = useState(hasError);

  if (items.length === 1) {
    const single = items[0]!;
    return (
      <Tool
        name={single.name}
        state={single.state}
        input={single.input}
        output={single.output}
        blobRef={single.blobRef}
        durationMs={single.durationMs}
      />
    );
  }

  return (
    <div
      className={cn(
        "w-full max-w-[92%] overflow-hidden rounded-lg border border-border/70 bg-card/70 text-xs",
        hasError && "border-destructive/40",
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left transition hover:bg-accent/50"
      >
        <Wrench className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="font-medium text-foreground">
          {runningCount > 0 ? `Running ${items.length} tool calls…` : `${items.length} tool calls`}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[11px]">
          {(totalBytes > 0 || totalMs > 0) && (
            <span className="font-mono text-muted-foreground">
              {[
                totalBytes > 0 ? formatBytes(totalBytes) : null,
                totalMs > 0 ? formatDuration(totalMs) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          )}
          {runningCount > 0 ? (
            <Loader2 aria-label="Running" className="h-3.5 w-3.5 animate-spin text-indigo-400" />
          ) : hasError ? (
            <XCircle aria-label="Failed" className="h-3.5 w-3.5 text-destructive" />
          ) : (
            <CheckCircle2 aria-label="Completed" className="h-3.5 w-3.5 text-emerald-500" />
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
        <div className="space-y-1.5 border-t border-border bg-background/40 p-2">
          {items.map((item) => (
            <Tool
              key={item.id}
              name={item.name}
              state={item.state}
              input={item.input}
              output={item.output}
              blobRef={item.blobRef}
              durationMs={item.durationMs}
              className="max-w-full"
            />
          ))}
        </div>
      )}
    </div>
  );
}
