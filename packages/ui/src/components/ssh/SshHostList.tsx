import { useMemo } from "react";
import { alphabeticCompare, type SshHostConfig } from "@nango/shared";
import { Terminal } from "lucide-react";

interface SshHostListProps {
  hosts: SshHostConfig[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

export function SshHostList({ hosts, selectedId, onSelect }: SshHostListProps) {
  const sorted = useMemo(
    () => [...hosts].sort((a, b) => alphabeticCompare(a.name, b.name)),
    [hosts],
  );

  if (sorted.length === 0) {
    return (
      <p className="px-2 py-6 text-center text-xs text-muted-foreground">
        No SSH hosts yet. Click + to add one.
      </p>
    );
  }

  return (
    <div className="space-y-1">
      {sorted.map((h) => (
        <button
          key={h.id}
          type="button"
          onClick={() => onSelect(h.id)}
          className={`w-full rounded-lg px-2.5 py-2 text-left text-xs transition ${
            selectedId === h.id ? "bg-accent text-foreground" : "hover:bg-accent/50"
          }`}
        >
          <div className="flex items-center gap-1.5">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                h.enabled ? "bg-emerald-500" : "bg-zinc-500"
              }`}
            />
            <span
              className={`truncate font-medium ${!h.enabled ? "text-muted-foreground line-through" : ""}`}
            >
              {h.name}
            </span>
            {h.sftpEnabled && (
              <span className="ml-auto shrink-0 rounded bg-muted px-1 font-mono text-[10px] text-muted-foreground">
                SFTP
              </span>
            )}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Terminal className="h-3 w-3 shrink-0 opacity-70" />
            <span className="truncate font-mono">
              {h.host}:{h.port}
            </span>
          </div>
        </button>
      ))}
    </div>
  );
}
