import { useState, type ComponentProps } from "react";
import type { BlobRef, SandboxOutputRef } from "@nango/shared";
import { Check, CheckCircle2, ChevronDown, Copy, Loader2, Wrench, X, XCircle } from "lucide-react";
import { api, getBlobRawUrl } from "../../lib/api";
import { formatBytes, formatDurationMs } from "../../lib/format";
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

function parseIfJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function formatJson(value: unknown): string {
  const normalized = parseIfJson(value);
  if (typeof normalized === "string") return normalized;
  try {
    return JSON.stringify(normalized, null, 2);
  } catch {
    return String(value);
  }
}

function buildCombinedPayload(input: unknown, output: unknown): Record<string, unknown> {
  const combined: Record<string, unknown> = {};
  if (input !== undefined) combined.input = parseIfJson(input);
  if (output !== undefined) combined.result = parseIfJson(output);
  return combined;
}

function getOutputBytes(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  return new TextEncoder().encode(formatJson(value)).byteLength;
}

function extractImageOutputs(output: unknown): SandboxOutputRef[] {
  const normalized = parseIfJson(output);
  if (!normalized || typeof normalized !== "object") return [];
  const obj = normalized as { data?: { outputs?: unknown }; outputs?: unknown };
  const list = obj.data?.outputs ?? obj.outputs;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (item): item is SandboxOutputRef =>
      Boolean(item) &&
      typeof item === "object" &&
      (item as SandboxOutputRef).kind === "image" &&
      typeof (item as SandboxOutputRef).blobPath === "string",
  );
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
  const [enlargedImg, setEnlargedImg] = useState<{ src: string; alt: string } | null>(null);
  const outputBytes = blobRef?.sizeBytes ?? getOutputBytes(output);
  const imageOutputs = extractImageOutputs(output);

  const hasBody = input !== undefined || output !== undefined;

  async function handleCopy() {
    if (!hasBody && !blobRef) return;
    setCopying(true);
    try {
      let resolvedOutput = output;
      if (blobRef?.path) {
        const res = await api.getBlobText(blobRef.path);
        resolvedOutput = res.content;
      }
      const text = formatJson(buildCombinedPayload(input, resolvedOutput));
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
      <div className="flex w-full items-center gap-1.5 px-3 py-1.5 transition hover:bg-accent/50">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <Wrench className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-mono font-medium text-foreground">{name}</span>
          {(outputBytes !== undefined || durationMs !== undefined) && (
            <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground">
              {[
                outputBytes !== undefined ? formatBytes(outputBytes) : null,
                durationMs !== undefined ? formatDurationMs(durationMs) : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          )}
        </button>
        <div className="flex shrink-0 items-center gap-1.5">
          {state === "running" && (
            <Loader2 aria-label="Running" className="h-3.5 w-3.5 animate-spin text-indigo-400" />
          )}
          {state === "completed" && (
            <CheckCircle2 aria-label="Completed" className="h-3.5 w-3.5 text-emerald-500" />
          )}
          {state === "error" && (
            <XCircle aria-label="Failed" className="h-3.5 w-3.5 text-destructive" />
          )}
          {(hasBody || blobRef) && (
            <button
              type="button"
              disabled={copying}
              onClick={() => void handleCopy()}
              title="Copy"
              aria-label="Copy"
              className="flex items-center rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              {copying ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : copied ? (
                <Check className="h-3 w-3 text-emerald-500" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </button>
          )}
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-label={open ? "Collapse" : "Expand"}
            className="flex items-center text-muted-foreground hover:text-foreground"
          >
            <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-180")} />
          </button>
        </div>
      </div>

      {imageOutputs.length > 0 && (
        <div className="flex flex-wrap gap-2 border-t border-border/60 bg-background/40 px-3 py-2">
          {imageOutputs.map((img) => {
            const src = getBlobRawUrl(img.blobPath!, img.mimeType ?? "image/webp");
            const alt = img.title ?? "Sandbox plot";
            return (
              <button
                key={img.ref}
                type="button"
                onClick={() => setEnlargedImg({ src, alt })}
                title={`Enlarge ${alt}`}
                className="overflow-hidden rounded border border-border/70 bg-white transition hover:ring-2 hover:ring-indigo-500/50"
              >
                <img src={src} alt={alt} className="h-16 w-auto max-w-28 object-contain" />
              </button>
            );
          })}
        </div>
      )}

      {open && hasBody && (
        <div className="border-t border-border bg-background/50 p-3">
          <pre
            className={cn(
              "max-h-64 overflow-auto rounded border border-border/60 bg-background p-2 font-mono text-[11px]",
              state === "error" ? "text-destructive" : "text-foreground/90",
            )}
          >
            {formatJson(buildCombinedPayload(input, output))}
          </pre>
        </div>
      )}

      {enlargedImg && (
        <div
          onClick={() => setEnlargedImg(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-6"
        >
          <button
            type="button"
            onClick={() => setEnlargedImg(null)}
            aria-label="Close image preview"
            className="absolute right-4 top-4 rounded-full bg-background/90 p-2 text-foreground shadow"
          >
            <X className="h-4 w-4" />
          </button>
          <img
            src={enlargedImg.src}
            alt={enlargedImg.alt}
            onClick={(e) => e.stopPropagation()}
            className="max-h-[90vh] max-w-[90vw] rounded-lg bg-white object-contain shadow-2xl"
          />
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
                totalMs > 0 ? formatDurationMs(totalMs) : null,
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
