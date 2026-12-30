import type { ScheduleDto } from "@nango/shared";
import { CalendarClock } from "lucide-react";
import { ResourceList } from "../shared/ResourceList";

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
  return (
    <ResourceList
      items={schedules}
      selectedId={selectedId}
      onSelect={onSelect}
      emptyText="No schedules yet. Click + to create one or ask Supervisor."
      dotClass={(s) =>
        s.lastError ? "bg-destructive" : s.enabled ? "bg-emerald-500" : "bg-zinc-500"
      }
      isDisabled={(s) => !s.enabled}
      subtitleIcon={<CalendarClock className="h-3 w-3 shrink-0 opacity-70" />}
      subtitleText={(s) => formatNextRun(s.nextRunAt, s.enabled)}
      subtitleMeta={(s) =>
        s.intervalValue && s.intervalUnit ? `/${s.intervalValue}${s.intervalUnit[0]}` : null
      }
    />
  );
}
