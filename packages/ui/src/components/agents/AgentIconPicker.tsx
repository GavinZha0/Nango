// Zero-dependency native emoji icon picker for agents (aligned with V1 EmojiPicker trigger & UX).
import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";

const EMOJI_FONT =
  '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", "Twemoji Mozilla", system-ui, sans-serif';

const ICON_GROUPS: ReadonlyArray<{ label: string; emojis: readonly string[] }> = [
  {
    label: "AI & Tech",
    emojis: ["🤖", "🧠", "⚡", "✨", "🔮", "🛸", "🛰️", "💻", "🖥️", "⚙️", "🔧", "🛠️"],
  },
  {
    label: "Data & Dev",
    emojis: ["📊", "📈", "📉", "🗄️", "🔍", "🧪", "🧬", "🐛", "🛡️", "🔐", "📡", "🌐"],
  },
  {
    label: "Work & Docs",
    emojis: ["📝", "📚", "📖", "🗂️", "📋", "📌", "🧭", "🎯", "💡", "🚀", "🏗️", "📦"],
  },
  {
    label: "Personas",
    emojis: ["🧑‍💻", "👩‍🔬", "🧑‍🏫", "🕵️", "🧙", "🦊", "🦉", "🐙", "🐝", "🦁", "🐉", "🌟"],
  },
];

interface AgentIconPickerProps {
  value?: string | null;
  onChange: (next: string | undefined) => void;
  disabled?: boolean;
}

export function AgentIconPicker({ value, onChange, disabled = false }: AgentIconPickerProps) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const trimmed = value?.trim() || "";
  const display = trimmed || "🤖";

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        aria-label="Pick agent icon"
        title={`Icon: ${display}`}
        className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-input bg-background text-base leading-none transition hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
      >
        <span aria-hidden style={{ fontFamily: EMOJI_FONT }}>
          {display}
        </span>
      </button>

      {open && (
        <div className="absolute top-9 right-0 z-40 w-64 rounded-lg border border-border bg-card p-2.5 shadow-xl">
          <div className="max-h-60 space-y-2.5 overflow-y-auto pr-0.5">
            {ICON_GROUPS.map((grp) => (
              <div key={grp.label}>
                <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {grp.label}
                </div>
                <div className="grid grid-cols-6 gap-1">
                  {grp.emojis.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      onClick={() => {
                        onChange(emoji);
                        setOpen(false);
                      }}
                      style={{ fontFamily: EMOJI_FONT }}
                      className={`flex h-8 w-8 items-center justify-center rounded-md text-base transition hover:bg-accent ${
                        display === emoji ? "bg-accent ring-1 ring-indigo-500" : ""
                      }`}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>

          <div className="mt-2 flex items-center gap-1.5 border-t border-border/60 pt-2">
            <input
              value={custom}
              onChange={(e) => setCustom(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  const v = custom.trim();
                  if (v) {
                    onChange(v);
                    setCustom("");
                    setOpen(false);
                  }
                }
              }}
              placeholder="Paste any emoji…"
              className="h-7 min-w-0 flex-1 rounded border border-input bg-background px-2 text-xs outline-none"
            />
            {trimmed && (
              <button
                type="button"
                onClick={() => {
                  onChange(undefined);
                  setOpen(false);
                }}
                title="Clear icon"
                className="inline-flex h-7 items-center gap-0.5 rounded border border-border px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="h-3 w-3" /> Clear
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
