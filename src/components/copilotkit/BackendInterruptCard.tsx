"use client";

import { useState, type ReactElement } from "react";
import { Check, ChevronDown, ChevronRight, Hand, Loader2, Send, X } from "lucide-react";
import { toast } from "sonner";

import type { InterruptRenderProps } from "@/lib/copilot/client";
import {
  buildConfirmPayload,
  isInterruptExpiredAt,
  normalizeInterruptItems,
  type NormalizedInterruptItem,
} from "@/lib/copilot/interrupt-helpers";

interface InterruptItemCardProps {
  item: NormalizedInterruptItem;
  isBatch: boolean;
  onResolve: (payload: unknown, interruptId?: string) => Promise<void>;
  onCancel: (interruptId?: string) => Promise<void>;
}

function InterruptItemCard({
  item,
  isBatch,
  onResolve,
  onCancel,
}: InterruptItemCardProps): ReactElement {
  const [textValue, setTextValue] = useState("");
  const [jsonValue, setJsonValue] = useState(item.jsonTemplate ?? "{}");
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [answered, setAnswered] = useState<"resolved" | "cancelled" | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const targetId = item.kind === "standard" ? item.id : undefined;

  const runAction = async (
    kind: "resolved" | "cancelled",
    fn: () => Promise<void>,
  ): Promise<void> => {
    setSubmitting(true);
    try {
      if (kind === "resolved" && isInterruptExpiredAt(item.expiresAt)) {
        toast.error("This prompt has expired.");
        await onCancel(targetId);
        return;
      }
      await fn();
      if (isBatch) {
        setAnswered(kind);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to resume agent.";
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleTextSubmit = (): void => {
    const trimmed = textValue.trim();
    if (!trimmed || submitting) return;
    void runAction("resolved", () => onResolve(trimmed, targetId));
  };

  const handleJsonSubmit = (): void => {
    if (submitting) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonValue);
      setJsonError(null);
    } catch {
      setJsonError("Enter valid JSON before submitting.");
      return;
    }
    void runAction("resolved", () => onResolve(parsed, targetId));
  };

  return (
    <div
      data-testid="backend-interrupt-card"
      data-interrupt-id={item.id}
      className="my-2 overflow-hidden rounded-lg border border-amber-500/40 bg-card shadow-xs"
    >
      <div className="flex items-center gap-2 border-b border-border/60 bg-amber-500/5 px-3 py-2">
        <Hand className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
        <span className="text-xs font-medium text-foreground">{item.title}</span>
        {item.reason && (
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            {item.reason}
          </span>
        )}
        <span className="flex-1" />
        {answered && (
          <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
            <Check className="h-2.5 w-2.5" aria-hidden />
            {answered === "resolved" ? "Answered" : "Cancelled"}
          </span>
        )}
      </div>

      <div className="space-y-2.5 px-3 py-2.5">
        <p className="whitespace-pre-wrap text-xs leading-relaxed text-foreground">
          {item.message}
        </p>

        {item.details && (
          <div>
            <button
              type="button"
              onClick={() => setDetailsOpen((prev) => !prev)}
              className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
            >
              {detailsOpen ? (
                <ChevronDown className="h-3 w-3" aria-hidden />
              ) : (
                <ChevronRight className="h-3 w-3" aria-hidden />
              )}
              Details
            </button>
            {detailsOpen && (
              <pre className="mt-1.5 max-h-40 overflow-auto rounded bg-muted/50 p-2 font-mono text-[11px] leading-relaxed text-foreground">
                {JSON.stringify(item.details, null, 2)}
              </pre>
            )}
          </div>
        )}

        {item.isExpired ? (
          <div className="flex items-center justify-between gap-2 rounded bg-muted/60 px-2.5 py-1.5 text-[11px] text-muted-foreground">
            <span>This prompt has expired.</span>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void runAction("cancelled", () => onCancel(targetId))}
              className="cursor-pointer rounded border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
            >
              Dismiss
            </button>
          </div>
        ) : answered ? null : (
          <div className="space-y-2 pt-0.5">
            {item.mode === "confirm" && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() =>
                    void runAction("resolved", () =>
                      onResolve(buildConfirmPayload(true, item.confirmPayloadStyle), targetId),
                    )
                  }
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-emerald-700 disabled:opacity-50"
                >
                  {submitting ? (
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                  ) : (
                    <Check className="h-3 w-3" aria-hidden />
                  )}
                  Approve
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() =>
                    void runAction("resolved", () =>
                      onResolve(buildConfirmPayload(false, item.confirmPayloadStyle), targetId),
                    )
                  }
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-destructive px-2.5 py-1 text-xs font-medium text-destructive-foreground transition-colors hover:bg-destructive/90 disabled:opacity-50"
                >
                  <X className="h-3 w-3" aria-hidden />
                  Reject
                </button>
                {item.kind === "standard" && (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void runAction("cancelled", () => onCancel(targetId))}
                    className="cursor-pointer rounded-md border border-border px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
                  >
                    Cancel
                  </button>
                )}
              </div>
            )}

            {item.mode === "select" && item.options && (
              <div className="flex flex-wrap items-center gap-1.5">
                {item.options.map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    disabled={submitting}
                    onClick={() => void runAction("resolved", () => onResolve(opt, targetId))}
                    className="cursor-pointer rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                  >
                    {opt}
                  </button>
                ))}
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void runAction("cancelled", () => onCancel(targetId))}
                  className="cursor-pointer rounded-md px-2 py-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
                >
                  {item.kind === "standard" ? "Cancel" : "Dismiss"}
                </button>
              </div>
            )}

            {item.mode === "text" && (
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={textValue}
                  disabled={submitting}
                  onChange={(e) => setTextValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      handleTextSubmit();
                    }
                  }}
                  placeholder="Type your response…"
                  className="min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
                />
                <button
                  type="button"
                  disabled={submitting || textValue.trim().length === 0}
                  onClick={handleTextSubmit}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                >
                  {submitting ? (
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                  ) : (
                    <Send className="h-3 w-3" aria-hidden />
                  )}
                  Submit
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void runAction("cancelled", () => onCancel(targetId))}
                  className="cursor-pointer rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                >
                  {item.kind === "standard" ? "Cancel" : "Dismiss"}
                </button>
              </div>
            )}

            {item.mode === "json" && (
              <div className="space-y-1.5">
                <textarea
                  value={jsonValue}
                  disabled={submitting}
                  rows={4}
                  onChange={(e) => {
                    setJsonValue(e.target.value);
                    if (jsonError) setJsonError(null);
                  }}
                  className="w-full rounded-md border border-input bg-background p-2 font-mono text-[11px] text-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
                />
                {jsonError && <p className="text-[11px] text-destructive">{jsonError}</p>}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={handleJsonSubmit}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                  >
                    {submitting ? (
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                    ) : (
                      <Send className="h-3 w-3" aria-hidden />
                    )}
                    Submit
                  </button>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void runAction("cancelled", () => onCancel(targetId))}
                    className="cursor-pointer rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                  >
                    {item.kind === "standard" ? "Cancel" : "Dismiss"}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Renders server-side AG-UI interrupts (standard `RUN_FINISHED.outcome = "interrupt"`
 * and legacy LangGraph `on_interrupt` custom events) inside the chat stream.
 */
export function BackendInterruptCard({
  event,
  interrupts,
  resolve,
  cancel,
}: InterruptRenderProps): ReactElement | null {
  const items = normalizeInterruptItems({ interrupts, event });
  if (items.length === 0) return null;

  const isBatch = items.length > 1;

  return (
    <div data-testid="backend-interrupt-group" className="space-y-2">
      {items.map((item) => (
        <InterruptItemCard
          key={item.id}
          item={item}
          isBatch={isBatch}
          onResolve={async (payload, id) => {
            await resolve(payload, id);
          }}
          onCancel={async (id) => {
            await cancel(id);
          }}
        />
      ))}
    </div>
  );
}
