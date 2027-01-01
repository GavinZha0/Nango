import type { CanvasBlockKind } from "@nango/shared";
import { ArrowUpRight } from "lucide-react";
import { useCanvasStore } from "../../store/canvas";
import { CanvasKindIcon } from "./CanvasCard";

export interface CanvasRefCardProps {
  itemId: string;
  title: string;
  revision: number;
  blockKinds: readonly CanvasBlockKind[];
  summary?: string;
}

export function CanvasRefCard({
  itemId,
  title,
  revision,
  blockKinds,
  summary,
}: CanvasRefCardProps) {
  const focusItem = useCanvasStore((s) => s.focusItem);

  return (
    <button
      type="button"
      onClick={() => focusItem(itemId)}
      className="group flex w-full max-w-[92%] items-center gap-2.5 rounded-lg border border-border/80 bg-card/90 px-3 py-2 text-left transition hover:border-indigo-500/50 hover:bg-accent/40"
    >
      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-indigo-500/10 text-indigo-500">
        <CanvasKindIcon kinds={blockKinds} className="h-3.5 w-3.5" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-xs font-medium text-foreground">{title}</span>
          {revision > 1 && (
            <span className="shrink-0 rounded bg-muted px-1 py-0.2 font-mono text-[10px] text-muted-foreground">
              v{revision}
            </span>
          )}
        </div>
        {summary && <div className="truncate text-[11px] text-muted-foreground">{summary}</div>}
      </div>
      <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition group-hover:text-foreground" />
    </button>
  );
}
