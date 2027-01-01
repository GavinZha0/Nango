import type { CanvasBlock, OutcomeRendererMode, OutcomeRendererSurface } from "@nango/shared";
import { renderCanvasBlock } from "./renderers";

export interface BlockListProps {
  blocks: readonly CanvasBlock[];
  surface: OutcomeRendererSurface;
  mode: OutcomeRendererMode;
  itemId?: string;
  title?: string;
}

export function BlockList({ blocks, surface, mode, itemId, title }: BlockListProps) {
  if (blocks.length === 0) {
    return <div className="py-6 text-center text-xs text-muted-foreground">Loading content…</div>;
  }

  const singleHtml = blocks.length === 1 && blocks[0]?.kind === "html" && surface === "maximized";

  return (
    <div className={singleHtml ? "flex h-full flex-col" : "space-y-3"}>
      {blocks.map((block, idx) => (
        <div
          key={block.blockId ?? `${block.kind}_${idx}`}
          className={singleHtml ? "flex-1 min-h-0" : undefined}
        >
          {renderCanvasBlock(block, { surface, mode, itemId, title })}
        </div>
      ))}
    </div>
  );
}
