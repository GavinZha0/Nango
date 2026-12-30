// Shared tag/chip list input with paste splitting, optional validation, and allow/deny styling.
import { useState } from "react";
import { Plus, RotateCcw, X } from "lucide-react";

export interface BadgeListInputProps {
  label: string;
  placeholder: string;
  emptyHint: string;
  items: string[];
  variant: "allow" | "deny";
  onChange: (next: string[]) => void;
  delimiterRe?: RegExp;
  pasteTestRe?: RegExp;
  validate?: (candidate: string) => string | null;
  onResetDefaults?: () => void;
}

export function BadgeListInput({
  label,
  placeholder,
  emptyHint,
  items,
  variant,
  onChange,
  delimiterRe = /\r?\n/,
  pasteTestRe = /\n/,
  validate,
  onResetDefaults,
}: BadgeListInputProps) {
  const [draft, setDraft] = useState("");
  const [itemError, setItemError] = useState<string | null>(null);

  function addItems(raw: string) {
    const candidates = raw
      .split(delimiterRe)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (candidates.length === 0) return;

    if (validate) {
      for (const c of candidates) {
        const err = validate(c);
        if (err) {
          setItemError(err);
          return;
        }
      }
    }

    const existing = new Set(items);
    const merged = [...items];
    for (const c of candidates) {
      if (!existing.has(c)) {
        existing.add(c);
        merged.push(c);
      }
    }
    setItemError(null);
    setDraft("");
    onChange(merged);
  }

  const badgeClass =
    variant === "deny"
      ? "border-destructive/35 bg-destructive/10 text-foreground"
      : "border-emerald-500/35 bg-emerald-500/10 text-foreground";

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground">{label}</span>
        {onResetDefaults && (
          <button
            type="button"
            onClick={onResetDefaults}
            className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
          >
            <RotateCcw className="h-3 w-3" />
            <span>Reset defaults</span>
          </button>
        )}
      </div>

      <div className="flex items-center gap-1.5">
        <input
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            if (itemError) setItemError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addItems(draft);
            }
          }}
          onPaste={(e) => {
            const pasted = e.clipboardData.getData("text");
            if (pasteTestRe.test(pasted)) {
              e.preventDefault();
              addItems(pasted);
            }
          }}
          placeholder={placeholder}
          className={`h-8 min-w-0 flex-1 rounded-md border bg-background px-2.5 font-mono text-xs outline-none transition ${
            itemError
              ? "border-destructive ring-1 ring-destructive/40"
              : "border-input focus:border-indigo-400"
          }`}
        />
        <button
          type="button"
          onClick={() => addItems(draft)}
          disabled={!draft.trim()}
          className="flex h-8 shrink-0 items-center gap-1 rounded-md border border-border px-2.5 text-xs hover:bg-accent disabled:opacity-40"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>Add</span>
        </button>
      </div>

      {itemError && <p className="text-[11px] text-destructive">{itemError}</p>}

      {items.length === 0 ? (
        <p className="rounded-md border border-dashed border-border/60 px-3 py-2 text-[11px] text-muted-foreground">
          {emptyHint}
        </p>
      ) : (
        <div className="flex flex-wrap gap-1.5 rounded-md border border-border/60 bg-muted/15 p-2.5">
          {items.map((entry) => (
            <span
              key={entry}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] ${badgeClass}`}
            >
              <span>{entry}</span>
              <button
                type="button"
                onClick={() => onChange(items.filter((x) => x !== entry))}
                title={`Remove ${entry}`}
                aria-label={`Remove ${entry}`}
                className="rounded p-0.5 opacity-70 transition hover:bg-background/40 hover:opacity-100"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
