import { useState } from "react";
import { Send } from "lucide-react";
import type { SuggestedReplyOption } from "@nango/shared";
import { cn } from "../../lib/cn";

export interface SuggestionChipsProps {
  options: readonly SuggestedReplyOption[];
  multiple?: boolean;
  disabled?: boolean;
  onSelect: (text: string) => void;
  className?: string;
}

export function SuggestionChips({
  options,
  multiple = false,
  disabled = false,
  onSelect,
  className,
}: SuggestionChipsProps) {
  const [selected, setSelected] = useState<string[]>([]);

  if (options.length === 0) return null;

  function handleClick(opt: SuggestedReplyOption) {
    if (disabled) return;
    const val = opt.value ?? opt.label;
    if (!multiple) {
      onSelect(val);
      return;
    }
    setSelected((prev) => (prev.includes(val) ? prev.filter((v) => v !== val) : [...prev, val]));
  }

  function handleSendMultiple() {
    if (disabled || selected.length === 0) return;
    const text = selected.join(", ");
    setSelected([]);
    onSelect(text);
  }

  return (
    <div className={cn("mt-1.5 flex flex-wrap items-center gap-1.5", className)}>
      {options.map((opt) => {
        const val = opt.value ?? opt.label;
        const active = multiple && selected.includes(val);
        return (
          <button
            key={`${opt.label}:${val}`}
            type="button"
            disabled={disabled}
            onClick={() => handleClick(opt)}
            className={cn(
              "rounded-full border px-2.5 py-1 text-[11px] transition disabled:opacity-40",
              active
                ? "border-primary bg-primary/15 text-primary"
                : "border-border/70 bg-muted/40 text-foreground/85 hover:border-primary/50 hover:bg-accent hover:text-foreground",
            )}
          >
            {opt.label}
          </button>
        );
      })}
      {multiple && selected.length > 0 && (
        <button
          type="button"
          disabled={disabled}
          onClick={handleSendMultiple}
          className="inline-flex items-center gap-1 rounded-full bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground transition hover:bg-primary/90 disabled:opacity-40"
        >
          <Send className="h-2.5 w-2.5" /> Send ({selected.length})
        </button>
      )}
    </div>
  );
}
