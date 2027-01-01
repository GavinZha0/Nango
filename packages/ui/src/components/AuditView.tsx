import { useCallback, useEffect, useState } from "react";
import type { AuditLogRecordDto } from "@nango/shared";
import { RefreshCw, ScrollText, ShieldAlert } from "lucide-react";
import { api } from "../lib/api";
import { useWorkbenchStore } from "../store/workbench";

const PAGE_SIZE = 25;

const ACTION_BADGE: Record<string, { label: string; cls: string }> = {
  login: { label: "Sign In", cls: "bg-emerald-500/15 text-emerald-400" },
  login_failed: { label: "Sign In Failed", cls: "bg-destructive/15 text-destructive" },
  login_locked: { label: "Rate Limited", cls: "bg-amber-500/15 text-amber-400" },
  logout: { label: "Sign Out", cls: "bg-muted text-muted-foreground" },
  setup: { label: "Initial Setup", cls: "bg-indigo-500/15 text-indigo-400" },
  password_change: { label: "Password Changed", cls: "bg-amber-500/15 text-amber-400" },
};

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function truncateClient(ua: string | null, max = 56): string {
  if (!ua) return "—";
  return ua.length > max ? `${ua.slice(0, max)}…` : ua;
}

export function AuditView() {
  const currentUser = useWorkbenchStore((s) => s.currentUser);
  const isAdmin = currentUser?.role === "admin";

  const [items, setItems] = useState<AuditLogRecordDto[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionFilter, setActionFilter] = useState("");
  const [offset, setOffset] = useState(0);

  const loadAudit = useCallback(
    async (nextAction: string, nextOffset: number) => {
      if (!isAdmin) return;
      setError(null);
      setLoading(true);
      try {
        const res = await api.listAuditLogs({
          category: "auth",
          action: nextAction || undefined,
          limit: PAGE_SIZE,
          offset: nextOffset,
        });
        setItems(res.items);
        setTotal(res.total);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load audit logs");
      } finally {
        setLoading(false);
      }
    },
    [isAdmin],
  );

  useEffect(() => {
    if (!isAdmin) return;
    let active = true;
    api
      .listAuditLogs({
        category: "auth",
        action: actionFilter || undefined,
        limit: PAGE_SIZE,
        offset,
      })
      .then((res) => {
        if (!active) return;
        setItems(res.items);
        setTotal(res.total);
        setError(null);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : "Failed to load audit logs");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [isAdmin, actionFilter, offset]);

  if (!isAdmin) {
    return (
      <main className="flex flex-1 items-center justify-center p-6">
        <div className="flex max-w-sm flex-col items-center gap-2 rounded-xl border border-border bg-card p-6 text-center">
          <ShieldAlert className="h-6 w-6 text-muted-foreground" />
          <h1 className="text-sm font-semibold">Admin Access Required</h1>
          <p className="text-xs text-muted-foreground">
            Only administrators can view system audit logs.
          </p>
        </div>
      </main>
    );
  }

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

  return (
    <main className="flex-1 overflow-y-auto p-6">
      <div className="w-full space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
          <div className="flex items-center gap-2.5">
            <ScrollText className="h-5 w-5 text-indigo-400" />
            <h1 className="text-lg font-semibold leading-tight">Audit</h1>
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              {total}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <select
              aria-label="Filter by event"
              value={actionFilter}
              onChange={(e) => {
                setActionFilter(e.target.value);
                setOffset(0);
              }}
              className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs outline-none focus:border-indigo-400"
            >
              <option value="">All Events</option>
              <option value="login">Sign In</option>
              <option value="login_failed">Sign In Failed</option>
              <option value="login_locked">Rate Limited</option>
              <option value="logout">Sign Out</option>
              <option value="setup">Initial Setup</option>
              <option value="password_change">Password Changed</option>
            </select>

            <button
              type="button"
              onClick={() => void loadAudit(actionFilter, offset)}
              className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {error && (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
            {error}
          </div>
        )}

        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-border bg-muted/40 text-[11px] uppercase tracking-wider text-muted-foreground">
              <tr>
                <th className="px-4 py-2.5 font-medium">Time</th>
                <th className="px-4 py-2.5 font-medium">User</th>
                <th className="px-4 py-2.5 font-medium">Event</th>
                <th className="px-4 py-2.5 font-medium">IP</th>
                <th className="px-4 py-2.5 font-medium">Client</th>
                <th className="px-4 py-2.5 font-medium">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {loading && items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                    Loading audit logs…
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                    No audit events yet.
                  </td>
                </tr>
              ) : (
                items.map((ev) => {
                  const badge = ACTION_BADGE[ev.action] ?? {
                    label: ev.action,
                    cls: "bg-muted text-muted-foreground",
                  };
                  return (
                    <tr key={ev.id} className="hover:bg-accent/30">
                      <td className="whitespace-nowrap px-4 py-2.5 text-muted-foreground">
                        {formatDateTime(ev.createdAt)}
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="font-medium text-foreground">{ev.actorName ?? "—"}</div>
                        {ev.actorEmail && (
                          <div className="font-mono text-[11px] text-muted-foreground">
                            {ev.actorEmail}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          className={`inline-flex rounded px-2 py-0.5 text-[11px] font-medium ${badge.cls}`}
                        >
                          {badge.label}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[11px] text-muted-foreground">
                        {ev.ipAddress ?? "—"}
                      </td>
                      <td
                        className="max-w-xs truncate px-4 py-2.5 text-[11px] text-muted-foreground"
                        title={ev.userAgent ?? undefined}
                      >
                        {truncateClient(ev.userAgent)}
                      </td>
                      <td className="px-4 py-2.5 text-[11px] text-muted-foreground">
                        {ev.detail ?? "—"}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {totalPages > 1 && (
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              {offset + 1}–{Math.min(offset + PAGE_SIZE, total)} of {total} events
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={offset === 0}
                onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
                className="rounded-md border border-border px-2.5 py-1 hover:bg-accent disabled:opacity-40"
              >
                Previous
              </button>
              <span>
                Page {currentPage} / {totalPages}
              </span>
              <button
                type="button"
                disabled={currentPage >= totalPages}
                onClick={() => setOffset((o) => o + PAGE_SIZE)}
                className="rounded-md border border-border px-2.5 py-1 hover:bg-accent disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
