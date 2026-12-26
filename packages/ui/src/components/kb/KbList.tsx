import { useMemo } from "react";
import { alphabeticCompare, type KbDefinition } from "@nango/shared";
import { BookOpen } from "lucide-react";

interface KbListProps {
  kbs: KbDefinition[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

export function KbList({ kbs, selectedId, onSelect }: KbListProps) {
  const sorted = useMemo(() => [...kbs].sort((a, b) => alphabeticCompare(a.name, b.name)), [kbs]);

  if (sorted.length === 0) {
    return (
      <p className="px-2 py-6 text-center text-xs text-muted-foreground">
        No knowledge bases in ~/Nango/space/kb/
      </p>
    );
  }

  return (
    <div className="space-y-1">
      {sorted.map((kb) => {
        const count = kb.folders.length > 0 ? kb.folders.length : kb.pageCount;
        const unit =
          kb.folders.length > 0
            ? count === 1
              ? "folder"
              : "folders"
            : count === 1
              ? "page"
              : "pages";
        return (
          <button
            key={kb.id}
            type="button"
            onClick={() => onSelect(kb.id)}
            className={`w-full rounded-lg px-2.5 py-2 text-left text-xs transition ${
              selectedId === kb.id ? "bg-accent text-foreground" : "hover:bg-accent/50"
            }`}
          >
            <div className="flex items-center gap-1.5">
              <BookOpen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span
                className={`truncate font-medium ${!kb.enabled ? "text-muted-foreground line-through" : ""}`}
              >
                {kb.name}
              </span>
              <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">
                {count} {unit}
              </span>
            </div>
            {kb.description && (
              <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{kb.description}</p>
            )}
          </button>
        );
      })}
    </div>
  );
}
