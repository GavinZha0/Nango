import type { CanvasBlockKind, CodeBlockPayload } from "@nango/shared";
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
  const liveCodeLang = useCanvasStore((s) => {
    const it = s.items.find((x) => x.id === itemId);
    if (it && it.blocks.length === 1 && it.blocks[0]?.kind === "code") {
      return (it.blocks[0].payload as Partial<CodeBlockPayload> | undefined)?.language;
    }
    return undefined;
  });
  const codeLanguage =
    blockKinds.length === 1 && blockKinds[0] === "code"
      ? (liveCodeLang ?? summary?.split("·").pop()?.trim())
      : undefined;

  return (
    <button
      type="button"
      onClick={() => focusItem(itemId)}
      className="group flex w-full max-w-[92%] cursor-pointer items-center gap-2 rounded-lg border border-border/80 bg-card/90 px-3 py-1.5 text-left text-xs transition hover:border-indigo-500/50 hover:bg-accent/40"
    >
      <div className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded bg-indigo-500/10 px-1 text-indigo-500">
        <CanvasKindIcon kinds={blockKinds} codeLanguage={codeLanguage} className="h-3.5 w-3.5" />
      </div>
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="truncate font-medium text-indigo-600 underline-offset-2 group-hover:underline dark:text-indigo-400">
          {title}
        </span>
        {revision > 1 && (
          <span className="shrink-0 rounded bg-muted px-1 font-mono text-[10px] leading-4 text-muted-foreground">
            v{revision}
          </span>
        )}
      </div>
      <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-indigo-500/70 transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-indigo-500" />
    </button>
  );
}
