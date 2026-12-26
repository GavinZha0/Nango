import { useMemo } from "react";
import { alphabeticCompare, type SkillDefinition } from "@nango/shared";

interface SkillListProps {
  skills: SkillDefinition[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

export function SkillList({ skills, selectedId, onSelect }: SkillListProps) {
  const sorted = useMemo(
    () => [...skills].sort((a, b) => alphabeticCompare(a.name, b.name)),
    [skills],
  );

  if (sorted.length === 0) {
    return (
      <p className="px-2 py-6 text-center text-xs text-muted-foreground">
        No skills in ~/Nango/space/skills/
      </p>
    );
  }

  return (
    <div className="space-y-1">
      {sorted.map((s) => (
        <button
          key={s.id}
          type="button"
          onClick={() => onSelect(s.id)}
          className={`w-full rounded-lg px-2.5 py-2 text-left text-xs transition ${
            selectedId === s.id ? "bg-accent" : "hover:bg-accent/50"
          }`}
        >
          <div className="flex items-center gap-1.5">
            <span className="truncate font-medium">{s.name}</span>
            {s.source && (
              <span className="rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                {s.source.type}
              </span>
            )}
          </div>
          <div className="mt-0.5 text-[11px] text-muted-foreground">v{s.version}</div>
        </button>
      ))}
    </div>
  );
}
