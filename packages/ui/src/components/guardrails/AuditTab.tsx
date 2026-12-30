import { RefreshCw } from "lucide-react";
import type { SecurityCheckpointId } from "@nango/shared";
import type { SecurityAuditEventDto, SecurityMapNodeDto } from "../../lib/api";

interface AuditTabProps {
  nodes: SecurityMapNodeDto[];
  events: SecurityAuditEventDto[];
  loading: boolean;
  nodeFilter: SecurityCheckpointId | "";
  actionFilter: string;
  rangeFilter: "24h" | "7d" | "all";
  onNodeFilterChange: (nodeId: SecurityCheckpointId | "") => void;
  onActionFilterChange: (action: string) => void;
  onRangeFilterChange: (range: "24h" | "7d" | "all") => void;
  onRefresh: () => void;
}

export function AuditTab({
  nodes,
  events,
  loading,
  nodeFilter,
  actionFilter,
  rangeFilter,
  onNodeFilterChange,
  onActionFilterChange,
  onRangeFilterChange,
  onRefresh,
}: AuditTabProps) {
  const titleById = new Map(nodes.map((n) => [n.id, n.title]));

  return (
    <div className="flex flex-1 flex-col gap-3 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Filter by checkpoint"
            value={nodeFilter}
            onChange={(e) => onNodeFilterChange(e.target.value as SecurityCheckpointId | "")}
            className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
          >
            <option value="">All checkpoints</option>
            {nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.title}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by action"
            value={actionFilter}
            onChange={(e) => onActionFilterChange(e.target.value)}
            className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
          >
            <option value="">All actions</option>
            <option value="deny">Deny</option>
            <option value="require_approval">Require approval</option>
            <option value="redact">Redact</option>
            <option value="block">Block</option>
            <option value="warn">Warn</option>
          </select>

          <select
            aria-label="Filter by time range"
            value={rangeFilter}
            onChange={(e) => onRangeFilterChange(e.target.value as "24h" | "7d" | "all")}
            className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
          >
            <option value="24h">Last 24 hours</option>
            <option value="7d">Last 7 days</option>
            <option value="all">All time</option>
          </select>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs hover:bg-accent disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </button>
      </div>

      <div className="flex-1 overflow-auto rounded-lg border border-border bg-background">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="sticky top-0 border-b border-border bg-muted/50 text-[11px] uppercase tracking-wider text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-semibold">Time</th>
              <th className="px-3 py-2 font-semibold">Checkpoint</th>
              <th className="px-3 py-2 font-semibold">Rule / Guard</th>
              <th className="px-3 py-2 font-semibold">Action</th>
              <th className="px-3 py-2 font-semibold">User</th>
              <th className="px-3 py-2 font-semibold">Summary</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {events.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-muted-foreground">
                  {loading ? "Loading audit events..." : "No security events match these filters."}
                </td>
              </tr>
            ) : (
              events.map((ev) => (
                <tr key={ev.id} className="hover:bg-muted/20">
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-muted-foreground">
                    {new Date(ev.createdAt).toLocaleString()}
                  </td>
                  <td className="px-3 py-2 font-medium text-foreground">
                    {titleById.get(ev.nodeId) ?? ev.nodeId}
                  </td>
                  <td className="px-3 py-2 font-mono text-[11px] text-foreground">
                    {ev.ruleOrGuard ?? ev.toolName ?? "—"}
                  </td>
                  <td className="px-3 py-2">
                    <span
                      className={`font-semibold capitalize ${
                        ev.action === "deny" || ev.action === "block"
                          ? "text-destructive"
                          : ev.action === "require_approval"
                            ? "text-amber-500"
                            : "text-foreground"
                      }`}
                    >
                      {ev.action.replaceAll("_", " ")}
                    </span>
                  </td>
                  <td className="px-3 py-2 font-mono text-[11px] text-muted-foreground">
                    {ev.userId}
                  </td>
                  <td className="max-w-[360px] truncate px-3 py-2 text-muted-foreground">
                    {ev.summary}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
