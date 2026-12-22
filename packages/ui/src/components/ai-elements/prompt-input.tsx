import { useRef, type FormEvent, type KeyboardEvent } from "react";
import { CornerDownLeft, Send } from "lucide-react";
import { cn } from "../../lib/cn";

export interface PromptInputProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  disabled?: boolean;
  running?: boolean;
  placeholder?: string;
  className?: string;
}

export function PromptInput({
  value,
  onChange,
  onSubmit,
  disabled = false,
  running = false,
  placeholder = "Message Nango…",
  className,
}: PromptInputProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    if (!value.trim() || disabled) return;
    onSubmit();
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!value.trim() || disabled) return;
      onSubmit();
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
    }
  }

  function handleInput(next: string) {
    onChange(next);
    const el = textareaRef.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    }
  }

  return (
    <form onSubmit={handleFormSubmit} className={cn("border-t border-border p-3", className)}>
      <div className="rounded-xl border border-input bg-background px-3 py-2 shadow-xs transition focus-within:ring-2 focus-within:ring-ring/40">
        <textarea
          ref={textareaRef}
          rows={1}
          value={value}
          onChange={(e) => handleInput(e.target.value)}
          onKeyDown={handleKeyDown}
          disabled={disabled}
          placeholder={placeholder}
          className="max-h-40 w-full resize-none bg-transparent text-sm leading-relaxed outline-none placeholder:text-muted-foreground disabled:opacity-50"
        />
        <div className="mt-1.5 flex items-center justify-between gap-2">
          <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
            <CornerDownLeft className="h-2.5 w-2.5" /> Enter to {running ? "steer" : "send"} ·
            Shift+Enter for newline
          </span>
          <button
            type="submit"
            disabled={disabled || !value.trim()}
            className={cn(
              "flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium text-white transition disabled:opacity-40",
              running ? "bg-amber-600 hover:bg-amber-500" : "bg-indigo-600 hover:bg-indigo-500",
            )}
          >
            <Send className="h-3 w-3" />
            <span>{running ? "Steer" : "Send"}</span>
          </button>
        </div>
      </div>
    </form>
  );
}
