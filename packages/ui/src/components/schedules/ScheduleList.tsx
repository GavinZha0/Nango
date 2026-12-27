import { useMemo } from "react";
import { alphabeticCompare } from "@nango/shared";
import { CalendarClock } from "lucide-react";
import type { ScheduleDto } from "../../lib/api";

interface ScheduleListProps {
  schedules: ScheduleDto[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

function formatNextRun(iso: string | null, enabled: boolean): string {
  if (!enabled) return "Disabled";
  if (!iso) return "Completed";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function ScheduleList({ schedules, selectedId, onSelect }: ScheduleListProps) {
  const sorted = useMemo(
    () => [...schedules].sort((a, b) => alphabeticCompare(a.name, b.name)),
    [schedules],
  );

  if (sorted.length === 0) {
    return (
      <p className="px-2 py-6 text-center text-xs text-muted-foreground">
        No schedules yet. Click + to create one or ask Supervisor.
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
            selectedId === s.id ? "bg-accent text-foreground" : "hover:bg-accent/50"
          }`}
        >
          <div className="flex items-center gap-1.5">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                s.lastError ? "bg-destructive" : s.enabled ? "bg-emerald-500" : "bg-zinc-500"
              }`}
            />
            <span
              className={`truncate font-medium ${!s.enabled ? "text-muted-foreground line-through" : ""}`}
            >
              {s.name}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <CalendarClock className="h-3 w-3 shrink-0 opacity-70" />
            <span className="truncate">{formatNextRun(s.nextRunAt, s.enabled)}</span>
            {s.intervalValue && s.intervalUnit && (
              <span className="ml-auto shrink-0 font-mono text-[10px]">
                /{s.intervalValue}
                {s.intervalUnit[0]}
              </span>
            )}
          </div>
        </button>
      ))}
    </div>
  );
}
