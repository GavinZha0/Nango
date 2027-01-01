import { useEffect } from "react";
import { LayoutGrid } from "lucide-react";
import { useCanvasStore } from "../../store/canvas";
import { CanvasCard } from "./CanvasCard";

export function CanvasPanel() {
  const { items, focusedId, maximizedId, setMaximized, clearFocus } = useCanvasStore();

  useEffect(() => {
    if (!focusedId) return;
    const timer = setTimeout(() => clearFocus(), 2000);
    return () => clearTimeout(timer);
  }, [focusedId, clearFocus]);

  const maxIdx = maximizedId ? items.findIndex((it) => it.id === maximizedId) : -1;
  const maxItem = maxIdx >= 0 ? items[maxIdx] : null;

  useEffect(() => {
    if (!maxItem) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMaximized(null);
      } else if (e.key === "ArrowLeft" && maxIdx > 0) {
        setMaximized(items[maxIdx - 1]!.id);
      } else if (e.key === "ArrowRight" && maxIdx < items.length - 1) {
        setMaximized(items[maxIdx + 1]!.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [maxItem, maxIdx, items, setMaximized]);

  if (items.length === 0) {
    return (
      <main className="flex flex-1 flex-col items-center justify-center gap-2.5 p-8 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
          <LayoutGrid className="h-5 w-5" />
        </div>
        <h2 className="text-sm font-medium text-foreground">Canvas is empty</h2>
        <p className="max-w-sm text-xs text-muted-foreground">
          Deliverables produced by the agent (reports, code, HTML previews) appear here as
          interactive cards.
        </p>
      </main>
    );
  }

  if (maxItem) {
    return (
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
        <CanvasCard
          item={maxItem}
          surface="maximized"
          index={maxIdx}
          total={items.length}
          onCloseMaximize={() => setMaximized(null)}
          onPrev={() => maxIdx > 0 && setMaximized(items[maxIdx - 1]!.id)}
          onNext={() => maxIdx < items.length - 1 && setMaximized(items[maxIdx + 1]!.id)}
        />
      </main>
    );
  }

  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-border px-4">
        <div className="flex items-center gap-2">
          <LayoutGrid className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-xs font-semibold tracking-wide text-foreground">Canvas</h2>
          <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
            {items.length}
          </span>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {items.map((item) => (
            <CanvasCard
              key={item.id}
              item={item}
              surface="card"
              highlighted={focusedId === item.id}
              onMaximize={() => setMaximized(item.id)}
            />
          ))}
        </div>
      </div>
    </main>
  );
}
