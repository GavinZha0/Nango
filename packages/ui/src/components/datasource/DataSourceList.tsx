import type { DataSourceConfig, DatabaseProvider } from "@nango/shared";
import { Database } from "lucide-react";
import { ResourceList } from "../shared/ResourceList";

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
  return (
    <ResourceList
      items={sources}
      selectedId={selectedId}
      onSelect={onSelect}
      emptyText="No data sources yet. Click + to add one."
      dotClass={(s) => (s.enabled ? "bg-emerald-500" : "bg-zinc-500")}
      isDisabled={(s) => !s.enabled}
      badgeText={(s) => PROVIDER_BADGE[s.provider]}
      subtitleIcon={<Database className="h-3 w-3 shrink-0 opacity-70" />}
      subtitleMono
      subtitleText={(s) =>
        s.provider === "sqlite"
          ? s.database
          : `${s.host ?? "127.0.0.1"}:${s.port ?? (s.provider === "postgres" ? 5432 : 3306)}/${s.database}`
      }
    />
  );
}
