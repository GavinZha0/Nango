import { Component, type ReactNode } from "react";
import type { CanvasBlock, OutcomeRendererMode, OutcomeRendererSurface } from "@nango/shared";
import { renderCanvasBlock } from "./renderers";

class BlockErrorBoundary extends Component<
  { kind: string; children: ReactNode },
  { error: string | null }
> {
  state: { error: string | null } = { error: null };

  static getDerivedStateFromError(err: unknown): { error: string } {
    return { error: err instanceof Error ? err.message : String(err) };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
          Failed to render <code className="font-mono">{this.props.kind}</code> block:{" "}
          {this.state.error}
        </div>
      );
    }
    return this.props.children;
  }
}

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

  const singleKind = blocks.length === 1 ? blocks[0]?.kind : undefined;
  const singleFullHeight =
    ((singleKind === "code" || singleKind === "table") &&
      (surface === "card" || surface === "maximized")) ||
    ((singleKind === "html" || singleKind === "mcp-app") && surface === "maximized");

  return (
    <div className={singleFullHeight ? "flex h-full flex-col" : "space-y-3"}>
      {blocks.map((block, idx) => (
        <div
          key={block.blockId ?? `${block.kind}_${idx}`}
          className={singleFullHeight ? "flex min-h-0 flex-1 flex-col" : undefined}
        >
          <BlockErrorBoundary kind={block.kind}>
            {renderCanvasBlock(block, { surface, mode, itemId, title })}
          </BlockErrorBoundary>
        </div>
      ))}
    </div>
  );
}
