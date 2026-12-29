import { useState, type FormEvent } from "react";
import { Check, HelpCircle, Send, Square, CheckSquare } from "lucide-react";
import type { ChoiceOption } from "@nango/shared";
import type { InteractionDecisionPayload } from "../../hooks/useNangoChat";
import { cn } from "../../lib/cn";

export interface ChoiceCardProps {
  title: string;
  payload?: unknown;
  resolved?: boolean;
  answeredBy?: string;
  onResolve: (decision: InteractionDecisionPayload) => void;
  className?: string;
}

interface ParsedChoicePayload {
  question: string | null;
  options: ChoiceOption[];
  multiple: boolean;
  allowOther: boolean;
}

function parseChoicePayload(payload: unknown): ParsedChoicePayload {
  if (!payload || typeof payload !== "object") {
    return { question: null, options: [], multiple: false, allowOther: false };
  }
  const p = payload as Record<string, unknown>;
  const question =
    typeof p.question === "string" && p.question.trim()
      ? p.question.trim()
      : typeof p.prompt === "string" && p.prompt.trim()
        ? p.prompt.trim()
        : null;
  const rawOptions = Array.isArray(p.options) ? p.options : [];
  const options: ChoiceOption[] = [];
  for (const item of rawOptions) {
    if (typeof item === "string" && item.trim()) {
      options.push({ label: item.trim() });
    } else if (item && typeof item === "object") {
      const o = item as Record<string, unknown>;
      const label = typeof o.label === "string" ? o.label.trim() : "";
      if (!label) continue;
      options.push({
        label,
        ...(typeof o.value === "string" && o.value.trim() ? { value: o.value.trim() } : {}),
        ...(typeof o.description === "string" && o.description.trim()
          ? { description: o.description.trim() }
          : {}),
      });
    }
  }
  return {
    question,
    options,
    multiple: p.multiple === true,
    allowOther: p.allowOther === true,
  };
}

export function ChoiceCard({
  title,
  payload,
  resolved = false,
  answeredBy,
  onResolve,
  className,
}: ChoiceCardProps) {
  const { question, options, multiple, allowOther } = parseChoicePayload(payload);
  const [selected, setSelected] = useState<string[]>([]);
  const [otherText, setOtherText] = useState("");

  function toggleOption(val: string) {
    setSelected((prev) => (prev.includes(val) ? prev.filter((v) => v !== val) : [...prev, val]));
  }

  function submitSingle(opt: ChoiceOption) {
    const val = opt.value ?? opt.label;
    onResolve({ approved: true, selected: [val], answer: val });
  }

  function submitMultiple(e: FormEvent) {
    e.preventDefault();
    const extra = otherText.trim();
    const combined = extra ? [...selected, extra] : selected;
    if (combined.length === 0) return;
    onResolve({ approved: true, selected: combined, answer: combined.join(", ") });
  }

  function submitOther(e: FormEvent) {
    e.preventDefault();
    const trimmed = otherText.trim();
    if (!trimmed) return;
    onResolve({ approved: true, selected: [trimmed], answer: trimmed });
  }

  return (
    <div
      className={cn(
        "w-full max-w-[90%] rounded-lg border border-sky-500/40 bg-sky-500/10 p-3 text-xs",
        className,
      )}
    >
      <div className="flex items-center gap-1.5 font-medium text-sky-500 dark:text-sky-400">
        <HelpCircle className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{title}</span>
        <span className="ml-auto rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px]">
          choice
        </span>
      </div>

      {question && (
        <p className="mt-2 whitespace-pre-wrap text-xs text-foreground/90">{question}</p>
      )}

      {resolved ? (
        <p className="mt-2 text-[11px] text-muted-foreground">
          {answeredBy === "chat" ? "Answered in chat." : "Response submitted."}
        </p>
      ) : (
        <div className="mt-2.5 space-y-2">
          <div className="flex flex-col gap-1.5">
            {options.map((opt) => {
              const val = opt.value ?? opt.label;
              const isChecked = selected.includes(val);
              return (
                <button
                  key={`${opt.label}:${val}`}
                  type="button"
                  onClick={() => (multiple ? toggleOption(val) : submitSingle(opt))}
                  className={cn(
                    "flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-left transition",
                    isChecked
                      ? "border-sky-500 bg-sky-500/15 text-foreground"
                      : "border-border/60 bg-background/80 text-foreground/90 hover:border-sky-500/60 hover:bg-sky-500/5",
                  )}
                >
                  {multiple &&
                    (isChecked ? (
                      <CheckSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-500" />
                    ) : (
                      <Square className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ))}
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{opt.label}</div>
                    {opt.description && (
                      <div className="mt-0.5 text-[11px] text-muted-foreground">
                        {opt.description}
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {allowOther && !multiple && (
            <form onSubmit={submitOther} className="flex items-center gap-1.5">
              <input
                value={otherText}
                onChange={(e) => setOtherText(e.target.value)}
                placeholder="Or type another response…"
                className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs outline-none focus:border-sky-500"
              />
              <button
                type="submit"
                disabled={!otherText.trim()}
                className="flex h-7 items-center gap-1 rounded-md bg-sky-600 px-2.5 font-medium text-white transition hover:bg-sky-500 disabled:opacity-40"
              >
                <Send className="h-3 w-3" /> Send
              </button>
            </form>
          )}

          {multiple ? (
            <form onSubmit={submitMultiple} className="space-y-1.5">
              {allowOther && (
                <input
                  value={otherText}
                  onChange={(e) => setOtherText(e.target.value)}
                  placeholder="Other (optional)…"
                  className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs outline-none focus:border-sky-500"
                />
              )}
              <div className="flex items-center gap-1.5">
                <button
                  type="submit"
                  disabled={selected.length === 0 && !otherText.trim()}
                  className="flex h-7 items-center gap-1 rounded-md bg-sky-600 px-2.5 font-medium text-white transition hover:bg-sky-500 disabled:opacity-40"
                >
                  <Check className="h-3 w-3" /> Submit
                </button>
                <button
                  type="button"
                  onClick={() => onResolve({ approved: false })}
                  className="flex h-7 items-center gap-1 rounded-md border border-border px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => onResolve({ approved: false })}
                className="flex h-6 items-center gap-1 rounded-md border border-border px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
