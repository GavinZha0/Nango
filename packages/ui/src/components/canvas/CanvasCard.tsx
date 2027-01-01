import { useEffect, useRef } from "react";
import type { CanvasBlockKind, CanvasItem, SavedCanvasArtifactRef } from "@nango/shared";
import {
  AppWindow,
  BarChart3,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  FileCode2,
  FileText,
  Image,
  Layers,
  List,
  Maximize2,
  Presentation,
  RefreshCw,
  Save,
  Sparkles,
  Table2,
  X,
} from "lucide-react";
import { cn } from "../../lib/cn";
import { BlockList } from "./BlockList";

export function CanvasKindIcon({
  kinds,
  className = "h-3.5 w-3.5",
}: {
  kinds: readonly CanvasBlockKind[];
  className?: string;
}) {
  if (kinds.length > 1) return <Layers className={className} />;
  const first = kinds[0];
  if (first === "a2ui") return <Sparkles className={className} />;
  if (first === "slides") return <Presentation className={className} />;
  if (first === "mcp-app") return <AppWindow className={className} />;
  if (first === "chart") return <BarChart3 className={className} />;
  if (first === "code") return <Code2 className={className} />;
  if (first === "html") return <FileCode2 className={className} />;
  if (first === "table") return <Table2 className={className} />;
  if (first === "image") return <Image className={className} />;
  if (first === "card_list") return <List className={className} />;
  return <FileText className={className} />;
}

export interface CanvasCardProps {
  item: CanvasItem;
  surface: "card" | "maximized";
  highlighted?: boolean;
  saved?: SavedCanvasArtifactRef;
  resaving?: boolean;
  index?: number;
  total?: number;
  onSave?: () => void;
  onResave?: () => void;
  onOpenArtifact?: (artifactId: string) => void;
  onMaximize?: () => void;
  onCloseMaximize?: () => void;
  onPrev?: () => void;
  onNext?: () => void;
}

export function CanvasCard({
  item,
  surface,
  highlighted = false,
  saved,
  resaving = false,
  index = 0,
  total = 1,
  onSave,
  onResave,
  onOpenArtifact,
  onMaximize,
  onCloseMaximize,
  onPrev,
  onNext,
}: CanvasCardProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const kinds = item.blocks.map((b) => b.kind);
  const isMax = surface === "maximized";
  const isStale = Boolean(saved && item.revision > saved.sourceRevision);

  useEffect(() => {
    if (highlighted && !isMax) {
      cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [highlighted, isMax]);

  return (
    <div
      ref={cardRef}
      data-canvas-item-id={item.id}
      className={cn(
        "flex flex-col overflow-hidden rounded-xl border border-border bg-card transition-shadow",
        isMax ? "h-full" : "h-[360px]",
        highlighted && !isMax && "ring-2 ring-indigo-500/70 shadow-md",
      )}
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-muted/30 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <CanvasKindIcon kinds={kinds} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <h3 className="truncate text-xs font-semibold text-foreground">{item.title}</h3>
          {item.revision > 1 && (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              v{item.revision}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {saved && !isStale ? (
            <button
              type="button"
              onClick={() => onOpenArtifact?.(saved.artifactId)}
              title="Open saved artifact"
              className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] font-medium text-emerald-600 transition hover:bg-emerald-500/10 dark:text-emerald-400"
            >
              <Check className="h-3 w-3" />
              <span>Saved</span>
            </button>
          ) : saved && isStale ? (
            <button
              type="button"
              disabled={resaving}
              onClick={onResave}
              title="Save updated revision as a new version"
              className="inline-flex h-6 items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 text-[11px] font-medium text-amber-700 transition hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-300"
            >
              <RefreshCw className={cn("h-3 w-3", resaving && "animate-spin")} />
              <span>Re-save</span>
            </button>
          ) : (
            onSave && (
              <button
                type="button"
                onClick={onSave}
                title="Save as Artifact"
                aria-label={`Save ${item.title}`}
                className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-muted-foreground transition hover:bg-accent hover:text-foreground"
              >
                <Save className="h-3 w-3" />
                <span>Save</span>
              </button>
            )
          )}

          {isMax ? (
            <>
              {total > 1 && (
                <div className="mr-1 flex items-center gap-0.5 rounded-md border border-border/70 bg-background px-1 py-0.5">
                  <button
                    type="button"
                    onClick={onPrev}
                    disabled={index <= 0}
                    title="Previous item (←)"
                    aria-label="Previous item"
                    className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-35"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <span className="px-1 font-mono text-[11px] text-muted-foreground">
                    {index + 1}/{total}
                  </span>
                  <button
                    type="button"
                    onClick={onNext}
                    disabled={index >= total - 1}
                    title="Next item (→)"
                    aria-label="Next item"
                    className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-35"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
              <button
                type="button"
                onClick={onCloseMaximize}
                title="Back to grid (Esc)"
                aria-label="Close maximized view"
                className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={onMaximize}
              title="Maximize"
              aria-label={`Maximize ${item.title}`}
              className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className={cn("min-h-0 flex-1 overflow-auto p-3", isMax && "p-4")}>
        <BlockList
          blocks={item.blocks}
          surface={surface}
          mode="live"
          itemId={item.id}
          title={item.title}
        />
      </div>
    </div>
  );
}
