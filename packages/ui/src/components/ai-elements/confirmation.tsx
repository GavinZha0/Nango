import { Suspense, lazy, useState, type ComponentProps, type FormEvent } from "react";
import type { A2uiBlockPayload } from "@nango/shared";
import { Check, HelpCircle, Send, ShieldAlert, X } from "lucide-react";
import type { InteractionDecisionPayload } from "../../hooks/useNangoChat";
import { cn } from "../../lib/cn";
import { ChoiceCard } from "../chat/ChoiceCard";

const LazyA2uiView = lazy(() => import("../canvas/A2uiView"));

export interface ConfirmationProps extends ComponentProps<"div"> {
  title: string;
  kind?: string;
  payload?: unknown;
  resolved?: boolean;
  answeredBy?: string;
  onResolve: (decision: InteractionDecisionPayload) => void;
}

function extractQuestionPrompt(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.prompt === "string" && p.prompt.trim()) return p.prompt.trim();
  if (typeof p.question === "string" && p.question.trim()) return p.question.trim();
  if (typeof p.message === "string" && p.message.trim()) return p.message.trim();
  return null;
}

function extractPlaceholder(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "Type your response…";
  const p = payload as Record<string, unknown>;
  return typeof p.placeholder === "string" && p.placeholder.trim()
    ? p.placeholder.trim()
    : "Type your response…";
}

export function Confirmation({
  title,
  kind,
  payload,
  resolved = false,
  answeredBy,
  onResolve,
  className,
  ...props
}: ConfirmationProps) {
  const [reply, setReply] = useState("");
  if (kind === "choice") {
    return (
      <ChoiceCard
        title={title}
        payload={payload}
        resolved={resolved}
        answeredBy={answeredBy}
        onResolve={onResolve}
        className={className}
      />
    );
  }
  const a2uiForm =
    kind === "form" && payload && typeof payload === "object"
      ? ((payload as { a2ui?: A2uiBlockPayload }).a2ui ?? null)
      : null;
  if (a2uiForm) {
    const promptText = extractQuestionPrompt(payload);
    return (
      <div
        className={cn(
          "w-full max-w-[92%] rounded-lg border border-sky-500/40 bg-sky-500/5 p-3 text-xs",
          className,
        )}
        {...props}
      >
        <div className="mb-2 flex items-center gap-1.5 font-medium text-sky-600 dark:text-sky-400">
          <HelpCircle className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">{title}</span>
          <span className="ml-auto rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px]">
            {resolved ? "submitted" : "form"}
          </span>
        </div>
        {promptText && (
          <p className="mb-2 whitespace-pre-wrap text-xs text-foreground/90">{promptText}</p>
        )}
        <Suspense
          fallback={<div className="py-3 text-xs text-muted-foreground">Loading form…</div>}
        >
          <LazyA2uiView
            payload={a2uiForm}
            surface="card"
            mode={resolved ? "snapshot" : "live"}
            onAction={(act) => {
              if (resolved) return;
              onResolve({
                approved: true,
                answer: JSON.stringify(act.context ?? { action: act.name }),
              });
            }}
          />
        </Suspense>
      </div>
    );
  }
  const isQuestion = kind === "question";
  const isPlanConfirm = kind === "plan_confirm";
  const questionPrompt = isQuestion ? extractQuestionPrompt(payload) : null;
  const questionPlaceholder = isQuestion ? extractPlaceholder(payload) : "Type your response…";

  function handleQuestionSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = reply.trim();
    if (!trimmed) return;
    onResolve({ approved: true, answer: trimmed });
  }

  return (
    <div
      className={cn(
        "w-full max-w-[90%] rounded-lg border p-3 text-xs",
        isQuestion ? "border-sky-500/40 bg-sky-500/10" : "border-amber-500/40 bg-amber-500/10",
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          "flex items-center gap-1.5 font-medium",
          isQuestion ? "text-sky-500 dark:text-sky-400" : "text-amber-500 dark:text-amber-400",
        )}
      >
        {isQuestion ? (
          <HelpCircle className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
        )}
        <span className="truncate">{title}</span>
        {kind && (
          <span
            className={cn(
              "ml-auto rounded px-1.5 py-0.5 font-mono text-[10px]",
              isQuestion ? "bg-sky-500/15" : "bg-amber-500/15",
            )}
          >
            {kind}
          </span>
        )}
      </div>

      {questionPrompt ? (
        <p className="mt-2 whitespace-pre-wrap text-xs text-foreground/90">{questionPrompt}</p>
      ) : (
        payload !== undefined && (
          <pre className="mt-2 max-h-36 overflow-auto rounded border border-border/40 bg-background/70 p-2 font-mono text-[11px] text-foreground/90">
            {JSON.stringify(payload, null, 2)}
          </pre>
        )
      )}

      {resolved ? (
        <p className="mt-2 text-[11px] text-muted-foreground">
          {answeredBy === "chat" ? "Answered in chat." : "Response submitted."}
        </p>
      ) : isQuestion ? (
        <form onSubmit={handleQuestionSubmit} className="mt-2.5 flex items-center gap-1.5">
          <input
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            placeholder={questionPlaceholder}
            className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs outline-none focus:border-sky-500"
          />
          <button
            type="submit"
            disabled={!reply.trim()}
            className="flex h-7 items-center gap-1 rounded-md bg-sky-600 px-2.5 font-medium text-white transition hover:bg-sky-500 disabled:opacity-40"
          >
            <Send className="h-3 w-3" /> Send
          </button>
          <button
            type="button"
            onClick={() => onResolve({ approved: false })}
            className="flex h-7 items-center gap-1 rounded-md border border-border px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            Cancel
          </button>
        </form>
      ) : (
        <div className="mt-2.5 space-y-2">
          {isPlanConfirm && (
            <input
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              placeholder="Optional feedback if rejecting or adjusting plan…"
              className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs outline-none"
            />
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onResolve({ approved: true })}
              className="flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 font-medium text-white transition hover:bg-emerald-500"
            >
              <Check className="h-3 w-3" /> Approve
            </button>
            <button
              type="button"
              onClick={() =>
                onResolve({
                  approved: false,
                  ...(reply.trim() ? { feedback: reply.trim() } : {}),
                })
              }
              className="flex items-center gap-1 rounded-md bg-red-600/85 px-2.5 py-1 font-medium text-white transition hover:bg-red-500"
            >
              <X className="h-3 w-3" /> Reject
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
