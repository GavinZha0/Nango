import { useEffect, useState } from "react";
import type { CanvasItem } from "@nango/shared";
import { LayoutGrid } from "lucide-react";
import { api } from "../../lib/api";
import { useCanvasStore } from "../../store/canvas";
import { useWorkbenchStore } from "../../store/workbench";
import { CanvasCard } from "./CanvasCard";
import { SaveArtifactDialog } from "./SaveArtifactDialog";

export function CanvasPanel() {
  const {
    sessionId,
    items,
    savedByItemId,
    focusedId,
    maximizedId,
    markSaved,
    setMaximized,
    clearFocus,
  } = useCanvasStore();
  const navigate = useWorkbenchStore((s) => s.navigate);
  const [saveTarget, setSaveTarget] = useState<CanvasItem | null>(null);
  const [resavingId, setResavingId] = useState<string | null>(null);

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

  async function handleResave(item: CanvasItem) {
    if (!sessionId) return;
    setResavingId(item.id);
    try {
      const res = await api.saveArtifact({
        sessionId,
        itemId: item.id,
        revision: item.revision,
        title: item.title,
      });
      markSaved(item.id, {
        artifactId: res.artifact.id,
        version: res.version,
        sourceRevision: item.revision,
      });
    } finally {
      setResavingId(null);
    }
  }

  function handleOpenArtifact(artifactId: string) {
    navigate(`/artifacts/${encodeURIComponent(artifactId)}`);
  }

  if (items.length === 0) {
    return (
      <main className="flex flex-1 flex-col items-center justify-center gap-2.5 p-8 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
          <LayoutGrid className="h-5 w-5" />
        </div>
        <h2 className="text-sm font-medium text-foreground">Canvas is empty</h2>
        <p className="max-w-sm text-xs text-muted-foreground">
          Deliverables produced by the agent (reports, charts, tables, code, HTML previews) appear
          here as interactive cards.
        </p>
      </main>
    );
  }

  return (
    <>
      {maxItem ? (
        <main className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
          <CanvasCard
            item={maxItem}
            surface="maximized"
            saved={savedByItemId[maxItem.id]}
            resaving={resavingId === maxItem.id}
            index={maxIdx}
            total={items.length}
            onSave={() => setSaveTarget(maxItem)}
            onResave={() => void handleResave(maxItem)}
            onOpenArtifact={handleOpenArtifact}
            onCloseMaximize={() => setMaximized(null)}
            onPrev={() => maxIdx > 0 && setMaximized(items[maxIdx - 1]!.id)}
            onNext={() => maxIdx < items.length - 1 && setMaximized(items[maxIdx + 1]!.id)}
          />
        </main>
      ) : (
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
                  saved={savedByItemId[item.id]}
                  resaving={resavingId === item.id}
                  onSave={() => setSaveTarget(item)}
                  onResave={() => void handleResave(item)}
                  onOpenArtifact={handleOpenArtifact}
                  onMaximize={() => setMaximized(item.id)}
                />
              ))}
            </div>
          </div>
        </main>
      )}

      {saveTarget && sessionId && (
        <SaveArtifactDialog
          sessionId={sessionId}
          itemId={saveTarget.id}
          revision={saveTarget.revision}
          defaultTitle={saveTarget.title}
          onClose={() => setSaveTarget(null)}
          onSaved={(ref) => markSaved(saveTarget.id, ref)}
        />
      )}
    </>
  );
}
