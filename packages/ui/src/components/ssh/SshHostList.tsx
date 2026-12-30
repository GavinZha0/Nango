import type { SshHostConfig } from "@nango/shared";
import { Terminal } from "lucide-react";
import { ResourceList } from "../shared/ResourceList";

interface SshHostListProps {
  hosts: SshHostConfig[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}

export function SshHostList({ hosts, selectedId, onSelect }: SshHostListProps) {
  return (
    <ResourceList
      items={hosts}
      selectedId={selectedId}
      onSelect={onSelect}
      emptyText="No SSH hosts yet. Click + to add one."
      dotClass={(h) => (h.enabled ? "bg-emerald-500" : "bg-zinc-500")}
      isDisabled={(h) => !h.enabled}
      badgeText={(h) => (h.sftpEnabled ? "SFTP" : null)}
      subtitleIcon={<Terminal className="h-3 w-3 shrink-0 opacity-70" />}
      subtitleMono
      subtitleText={(h) => `${h.host}:${h.port}`}
    />
  );
}
