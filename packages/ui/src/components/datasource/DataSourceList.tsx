import { useMemo } from "react";
import { alphabeticCompare, type DataSourceConfig, type DatabaseProvider } from "@nango/shared";
import { Database } from "lucide-react";

const PROVIDER_BADGE: Record<DatabaseProvider, string> = {
  postgres: "PG",
  mysql: "MySQL",
  mariadb: "MariaDB",
  sqlite: "SQLite",
};

interface DataSourceListProps {
  sources: DataSourceConfig[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

export function DataSourceList({ sources, selectedId, onSelect }: DataSourceListProps) {
  const sorted = useMemo(
    () => [...sources].sort((a, b) => alphabeticCompare(a.name, b.name)),
    [sources],
  );

  if (sorted.length === 0) {
    return (
      <p className="px-2 py-6 text-center text-xs text-muted-foreground">
        No data sources yet. Click + to add one.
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
                s.enabled ? "bg-emerald-500" : "bg-zinc-500"
              }`}
            />
            <span
              className={`truncate font-medium ${!s.enabled ? "text-muted-foreground line-through" : ""}`}
            >
              {s.name}
            </span>
            <span className="ml-auto shrink-0 rounded bg-muted px-1 font-mono text-[10px] text-muted-foreground">
              {PROVIDER_BADGE[s.provider]}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Database className="h-3 w-3 shrink-0 opacity-70" />
            <span className="truncate font-mono">
              {s.provider === "sqlite"
                ? s.database
                : `${s.host ?? "127.0.0.1"}:${s.port ?? (s.provider === "postgres" ? 5432 : 3306)}/${s.database}`}
            </span>
          </div>
        </button>
      ))}
    </div>
  );
}
