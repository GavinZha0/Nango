import { useMemo, type ReactNode } from "react";
import { alphabeticCompare } from "@nango/shared";

interface ResourceListProps<T extends { id: string; name: string }> {
  items: readonly T[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  emptyText: string;
  dotClass: (item: T) => string;
  isDisabled?: (item: T) => boolean;
  badgeText?: (item: T) => string | null | undefined;
  subtitleIcon: ReactNode;
  subtitleText: (item: T) => string;
  subtitleMono?: boolean;
  subtitleMeta?: (item: T) => string | null | undefined;
}

export function ResourceList<T extends { id: string; name: string }>({
  items,
  selectedId,
  onSelect,
  emptyText,
  dotClass,
  isDisabled,
  badgeText,
  subtitleIcon,
  subtitleText,
  subtitleMono = false,
  subtitleMeta,
}: ResourceListProps<T>) {
  const sorted = useMemo(
    () => [...items].sort((a, b) => alphabeticCompare(a.name, b.name)),
    [items],
  );

  if (sorted.length === 0) {
    return <p className="px-2 py-6 text-center text-xs text-muted-foreground">{emptyText}</p>;
  }

  return (
    <div className="space-y-1">
      {sorted.map((item) => {
        const disabled = isDisabled?.(item) ?? false;
        const badge = badgeText?.(item);
        const meta = subtitleMeta?.(item);
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelect(item.id)}
            className={`w-full rounded-lg px-2.5 py-2 text-left text-xs transition ${
              selectedId === item.id ? "bg-accent text-foreground" : "hover:bg-accent/50"
            }`}
          >
            <div className="flex items-center gap-1.5">
              <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass(item)}`} />
              <span
                className={`truncate font-medium ${disabled ? "text-muted-foreground line-through" : ""}`}
              >
                {item.name}
              </span>
              {badge && (
                <span className="ml-auto shrink-0 rounded bg-muted px-1 font-mono text-[10px] text-muted-foreground">
                  {badge}
                </span>
              )}
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
              {subtitleIcon}
              <span className={`truncate ${subtitleMono ? "font-mono" : ""}`}>
                {subtitleText(item)}
              </span>
              {meta && <span className="ml-auto shrink-0 font-mono text-[10px]">{meta}</span>}
            </div>
          </button>
        );
      })}
    </div>
  );
}
