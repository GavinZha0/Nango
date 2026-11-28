"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { CredentialFormDialog, type CredentialRow } from "@/components/admin/CredentialFormDialog";
import { formatTimestamp } from "@/components/admin/format";
import { useDisplayTimezone } from "@/hooks/useDisplayTimezone";
import { alphabeticCompare } from "@/lib/utils/sort";
import { SortableHeader, useTableSort } from "@/components/admin/SortableHeader";
import { readApiError } from "@/lib/http/error-envelope";
import { Check, Copy, KeyRound, Lock, LockOpen, Plus, Trash2 } from "lucide-react";

import { cn } from "@/lib/utils";
import type { CredentialServiceType } from "@/lib/db/schema";

// Type label map

const TYPE_LABELS: Record<string, string> = {
  api_key: "API Key",
  bearer_token: "Bearer Token",
  basic_auth: "Basic Auth",
  oauth_client: "OAuth Client",
  keypair: "Key Pair",
  private_key: "Private Key",
};

function extractPrimarySecret(
  type: string,
  payload: Record<string, unknown> | undefined,
): string | null {
  if (!payload) return null;
  const byType: Record<string, unknown> = {
    api_key: payload.key,
    bearer_token: payload.token,
    basic_auth: payload.password,
    oauth_client: payload.clientSecret,
    keypair: payload.secretKey,
    private_key: payload.privateKey,
  };
  const candidate =
    byType[type] ??
    payload.token ??
    payload.key ??
    payload.password ??
    payload.clientSecret ??
    payload.secretKey ??
    payload.privateKey;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : null;
}

function formatCountdown(seconds: number): string {
  const safe = Math.max(0, seconds);
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

interface ServiceCategory {
  service: CredentialServiceType;
  label: string;
}

const SERVICE_CATEGORIES: ReadonlyArray<ServiceCategory> = [
  { service: "llm", label: "LLM" },
  { service: "agent", label: "Agent" },
  { service: "search", label: "Search" },
  { service: "observability", label: "Observability" },
  { service: "integration", label: "Integration" },
  { service: "datasource", label: "Datasource" },
  { service: "calendar", label: "Calendar" },
  { service: "voice", label: "Voice" },
];

// Delete button with confirmation

interface DeleteButtonProps {
  row: CredentialRow;
  onRefresh: () => void;
}

function DeleteButton({ row, onRefresh }: DeleteButtonProps): ReactNode {
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");

  async function handleDelete() {
    setWorking(true);
    setError("");
    const res = await fetch(`/api/admin/credentials/${row.id}`, { method: "DELETE" });
    setWorking(false);
    if (!res.ok) {
      if (res.status === 409) {
        // Envelope: `{ ok:false, code:"CONFLICT", message, requestId,
        // details: { usages } }`. `error` fallback covers any
        // un-migrated route.
        const body = await res.json().catch(() => null);
        setError(
          body?.message
            ?? body?.error
            ?? "This credential is in use and cannot be deleted.",
        );
      } else {
        setError("Delete failed — please try again.");
      }
      return;
    }
    setOpen(false);
    onRefresh();
  }

  return (
    <>
      <button
        className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:text-destructive hover:bg-accent"
        onClick={() => { setError(""); setOpen(true); }}
        aria-label={`Delete ${row.name}`}
      >
        <Trash2 className="h-4 w-4" />
      </button>

      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete credential</AlertDialogTitle>
            <AlertDialogDescription>
              Permanently delete <strong>{row.name}</strong>? Any services using this
              credential will lose access. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={working}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDelete}
              disabled={working}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {working ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

// Enabled switch

interface EnabledSwitchProps {
  row: CredentialRow;
  onRefresh: () => void;
}

/**
 * Tolerant boolean coercion. The wire format should be a JS boolean,
 * but a defence-in-depth guard against stringified booleans
 * ("true"/"false"/"t"/"f") avoids a class of stale-data /
 * driver-quirk bugs where the Switch would otherwise read a non-empty
 * string as truthy and refuse to ever flip to "off". Returns false
 * for null/undefined/anything unrecognised — safer default for a
 * credential gate.
 */
function coerceEnabled(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.toLowerCase();
    if (v === "true" || v === "t") return true;
    if (v === "false" || v === "f") return false;
  }
  return false;
}

function EnabledSwitch({ row, onRefresh }: EnabledSwitchProps): ReactNode {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isEnabled = coerceEnabled(row.enabled);

  async function toggle() {
    setWorking(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/credentials/${row.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: !isEnabled }),
      });
      if (!res.ok) {
        // Surface non-2xx so the user knows the toggle didn't actually
        // land — without this, the Switch silently snaps back on
        // `onRefresh()` and looks like "click did nothing".
        const detail = await res
          .json()
          .then((body: { message?: string }) => body?.message)
          .catch(() => res.statusText);
        setError(detail ?? `HTTP ${res.status}`);
        return;
      }
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorking(false);
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <Switch
        checked={isEnabled}
        onCheckedChange={toggle}
        disabled={working}
        aria-label={isEnabled ? "Disable credential" : "Enable credential"}
      />
      {error && (
        <span className="text-xs text-destructive" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

type CredentialSortColumn = "name" | "provider";

export function CredentialManagement(): ReactNode {
  const tz = useDisplayTimezone();
  const [rows, setRows] = useState<CredentialRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState<CredentialRow | undefined>(undefined);
  const [revision, setRevision] = useState(0);
  const [activeServiceType, setActiveServiceType] = useState<CredentialServiceType>("llm");

  // 3-minute admin reveal window state (kept strictly in component memory)
  const [secretsById, setSecretsById] = useState<Record<string, Record<string, unknown>> | null>(
    null,
  );
  const [unlockExpiresAt, setUnlockExpiresAt] = useState<number | null>(null);
  const [remainingSec, setRemainingSec] = useState(0);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [unlockPassword, setUnlockPassword] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const isUnlockedRef = useRef(false);
  useEffect(() => {
    isUnlockedRef.current = secretsById !== null;
  }, [secretsById]);

  const lockNow = useCallback((notifyServer = true) => {
    setSecretsById(null);
    setUnlockExpiresAt(null);
    setRemainingSec(0);
    if (notifyServer) {
      void fetch("/api/admin/credentials/lock", {
        method: "POST",
        keepalive: true,
      }).catch(() => {});
    }
  }, []);

  // Auto-lock on leaving the page or closing the tab.
  useEffect(() => {
    function handleBeforeUnload() {
      if (isUnlockedRef.current) {
        void fetch("/api/admin/credentials/lock", {
          method: "POST",
          keepalive: true,
        }).catch(() => {});
      }
    }
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      if (isUnlockedRef.current) {
        void fetch("/api/admin/credentials/lock", {
          method: "POST",
          keepalive: true,
        }).catch(() => {});
      }
    };
  }, []);

  // Countdown tick while unlocked.
  useEffect(() => {
    if (unlockExpiresAt === null) return;
    const expiresAt = unlockExpiresAt;
    function updateRemaining() {
      const left = Math.ceil((expiresAt - Date.now()) / 1000);
      if (left <= 0) {
        lockNow(true);
      } else {
        setRemainingSec(left);
      }
    }
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 1000);
    return () => window.clearInterval(timer);
  }, [unlockExpiresAt, lockNow]);

  const fetchSecrets = useCallback(async () => {
    const res = await fetch("/api/admin/credentials/secrets", { cache: "no-store" });
    if (!res.ok) {
      lockNow(false);
      return false;
    }
    const data = (await res.json()) as {
      expiresAt: number;
      secrets: Record<string, Record<string, unknown>>;
    };
    setSecretsById(data.secrets);
    setUnlockExpiresAt(data.expiresAt);
    setRemainingSec(Math.max(0, Math.ceil((data.expiresAt - Date.now()) / 1000)));
    return true;
  }, [lockNow]);

  async function handleUnlockSubmit(e: FormEvent) {
    e.preventDefault();
    setUnlockError("");
    setUnlocking(true);
    try {
      const res = await fetch("/api/admin/credentials/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: unlockPassword }),
      });
      if (!res.ok) {
        setUnlockError(await readApiError(res));
        return;
      }
      const ok = await fetchSecrets();
      if (!ok) {
        setUnlockError("Failed to load secrets — please try again.");
        return;
      }
      setUnlockPassword("");
      setUnlockOpen(false);
    } catch {
      setUnlockError("Unexpected error — please try again.");
    } finally {
      setUnlocking(false);
    }
  }

  async function handleCopyRowSecret(row: CredentialRow) {
    const secret = extractPrimarySecret(row.type, secretsById?.[row.id]);
    if (!secret || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(secret);
      setCopiedId(row.id);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === row.id ? null : prev));
      }, 1500);
    } catch {
      // Clipboard API may reject in insecure HTTP contexts or without permission.
    }
  }

  const { sortColumn, sortDirection, handleSort } = useTableSort<CredentialSortColumn>("name");

  useEffect(() => {
    let cancelled = false;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch("/api/admin/credentials");
        if (!cancelled && res.ok) {
          const data = (await res.json()) as CredentialRow[];
          // Normalise `enabled` at the boundary so every downstream
          // render path (Switch, row opacity, edit dialog) sees a real
          // boolean. The server-side route already returns booleans,
          // but coerceEnabled is a defensive belt that fixes a Switch
          // that's stuck "on" should anything ever leak a "t"/"f"
          // string through this column.
          setRows(
            data.map((r) => ({ ...r, enabled: coerceEnabled(r.enabled) })),
          );
        } else if (!cancelled && !res.ok) {
          setError(`Failed to load credentials (HTTP ${res.status})`);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load credentials");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load();
    return () => { cancelled = true; };
  }, [revision]);

  function refresh() {
    setRevision((r) => r + 1);
    if (isUnlockedRef.current) {
      void fetchSecrets();
    }
  }

  const countByService = useMemo(() => {
    const counts: Partial<Record<CredentialServiceType, number>> = {};
    for (const r of rows) {
      const st = r.serviceType as CredentialServiceType;
      counts[st] = (counts[st] ?? 0) + 1;
    }
    return counts;
  }, [rows]);

  const filteredRows = useMemo(() => {
    return rows.filter((r) => r.serviceType === activeServiceType);
  }, [rows, activeServiceType]);

  const sortedRows = useMemo(() => {
    return [...filteredRows].sort((a, b) => {
      let result = 0;
      if (sortColumn === "name") {
        result = alphabeticCompare(a.name, b.name);
      } else if (sortColumn === "provider") {
        result = alphabeticCompare(a.provider ?? "", b.provider ?? "");
      }
      if (result === 0) {
        result = alphabeticCompare(a.name, b.name);
      }
      return sortDirection === "asc" ? result : -result;
    });
  }, [filteredRows, sortColumn, sortDirection]);

  return (
    <div className="flex flex-col gap-6">
      {/* Header */}
      <div className="flex items-center gap-3">
        <KeyRound className="h-6 w-6 shrink-0 text-muted-foreground" />
        <div className="flex-1">
          <h1 className="text-xl font-bold tracking-tight">Credentials</h1>
        </div>
        {secretsById !== null ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => lockNow(true)}
            data-testid="credential-lock-btn"
          >
            <LockOpen className="h-4 w-4 text-amber-500" />
            <span className="font-mono tabular-nums">{formatCountdown(remainingSec)}</span>
            <span className="text-muted-foreground">Lock</span>
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setUnlockPassword("");
              setUnlockError("");
              setUnlockOpen(true);
            }}
            data-testid="credential-unlock-btn"
          >
            <Lock className="h-4 w-4" />
            Unlock Secrets
          </Button>
        )}
        <Button size="sm" onClick={() => setCreateOpen(true)}>
          <Plus className="h-4 w-4" />
          New Credential
        </Button>
      </div>

      {/* Service Type Filter Bar */}
      <div className="flex flex-wrap items-center gap-2">
        {SERVICE_CATEGORIES.map((cat) => {
          const isSelected = activeServiceType === cat.service;
          const count = countByService[cat.service] ?? 0;
          return (
            <button
              key={cat.service}
              type="button"
              onClick={() => setActiveServiceType(cat.service)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer",
                isSelected
                  ? "bg-primary text-primary-foreground shadow-sm"
                  : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground border border-border/50",
              )}
            >
              <span>{cat.label}</span>
              <span
                className={cn(
                  "rounded-full px-1.5 py-0.5 text-[10px] tabular-nums font-mono",
                  isSelected
                    ? "bg-primary-foreground/20 text-primary-foreground font-semibold"
                    : "bg-background/80 text-muted-foreground border border-border/40",
                )}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Table */}
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHeader
                label="Name"
                column="name"
                currentColumn={sortColumn}
                currentDirection={sortDirection}
                onSort={handleSort}
              />
              <SortableHeader
                label="Provider"
                column="provider"
                currentColumn={sortColumn}
                currentDirection={sortDirection}
                onSort={handleSort}
              />
              <TableHead>Credential Type</TableHead>
              <TableHead>Secret Key</TableHead>
              <TableHead>Endpoints</TableHead>
              <TableHead>Usage</TableHead>
              <TableHead>Active</TableHead>
              <TableHead>Updated</TableHead>
              <TableHead className="w-10" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={9} className="py-10 text-center text-sm text-muted-foreground">
                  Loading…
                </TableCell>
              </TableRow>
            ) : error ? (
              <TableRow>
                <TableCell colSpan={9} className="py-10 text-center text-sm text-destructive">
                  {error}
                </TableCell>
              </TableRow>
            ) : sortedRows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={9} className="py-10 text-center text-sm text-muted-foreground">
                  No credentials yet.
                </TableCell>
              </TableRow>
            ) : (
              sortedRows.map((row) => (
                <TableRow
                  key={row.id}
                  data-testid="credential-row"
                  data-name={row.name}
                  className={row.enabled ? "" : "opacity-40"}
                >
                  {/* Name — click to edit */}
                  <TableCell>
                    <button
                      onClick={() => setEditing(row)}
                      aria-label={`Edit ${row.name}`}
                      className="font-medium underline-offset-2 hover:underline hover:text-foreground text-left"
                    >
                      {row.name}
                    </button>
                  </TableCell>

                  <TableCell className="text-muted-foreground">
                    {row.provider ?? "—"}
                  </TableCell>

                  <TableCell className="text-muted-foreground">
                    {TYPE_LABELS[row.type] ?? row.type}
                  </TableCell>

                  <TableCell className="font-mono text-sm text-muted-foreground">
                    <div className="flex items-center gap-1.5">
                      <span>{row.metadata?.keyPreview ?? "—"}</span>
                      {secretsById !== null && extractPrimarySecret(row.type, secretsById[row.id]) && (
                        <button
                          type="button"
                          onClick={() => void handleCopyRowSecret(row)}
                          className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
                          aria-label={`Copy secret for ${row.name}`}
                          title="Copy secret"
                        >
                          {copiedId === row.id ? (
                            <Check className="h-3.5 w-3.5 text-emerald-500" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                      )}
                    </div>
                  </TableCell>

                  <TableCell className="max-w-xs">
                    {row.restUrl || row.aguiUrl ? (
                      <div className="flex flex-col gap-0.5">
                        {row.restUrl && (
                          <span className="flex items-center gap-1 text-xs text-muted-foreground">
                            <span className="shrink-0 font-medium text-foreground/60">
                              {row.provider === "a2a" ? "A2A" : "REST"}
                            </span>
                            <span className="truncate" title={row.restUrl}>{row.restUrl}</span>
                            {row.provider === "a2a" && row.metadata?.agentIds?.length ? (
                              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground/80">
                                {row.metadata.agentIds.length} agents
                              </span>
                            ) : null}
                          </span>
                        )}
                        {row.aguiUrl && (
                          <span className="flex items-center gap-1 text-xs text-muted-foreground">
                            <span className="shrink-0 font-medium text-foreground/60">AGUI</span>
                            <span className="truncate" title={row.aguiUrl}>{row.aguiUrl}</span>
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>

                  <TableCell className="text-center text-sm text-muted-foreground">
                    {row.usageCount > 0 ? row.usageCount : "—"}
                  </TableCell>

                  <TableCell>
                    <EnabledSwitch row={row} onRefresh={refresh} />
                  </TableCell>

                  <TableCell className="text-sm text-muted-foreground">
                    {formatTimestamp(row.updatedAt, tz)}
                  </TableCell>

                  <TableCell>
                    <DeleteButton row={row} onRefresh={refresh} />
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      {/* Create dialog */}
      <CredentialFormDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onSuccess={refresh}
        serviceType={activeServiceType}
      />

      {/* Edit dialog */}
      <CredentialFormDialog
        open={editing !== undefined}
        onOpenChange={(open) => { if (!open) setEditing(undefined); }}
        onSuccess={refresh}
        editing={editing}
        decryptedPayload={editing && secretsById ? secretsById[editing.id] : undefined}
      />

      {/* Step-up password dialog for 3-minute secret reveal window */}
      <Dialog open={unlockOpen} onOpenChange={setUnlockOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Unlock Credential Secrets</DialogTitle>
            <DialogDescription>
              Enter password to view secrets for 3 minutes.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleUnlockSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="unlock-password">Password</Label>
              <Input
                id="unlock-password"
                type="password"
                value={unlockPassword}
                onChange={(e) => setUnlockPassword(e.target.value)}
                required
                autoFocus
                autoComplete="current-password"
              />
            </div>
            {unlockError && <p className="text-sm text-destructive">{unlockError}</p>}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setUnlockOpen(false)}
                disabled={unlocking}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={unlocking} data-testid="credential-unlock-submit">
                {unlocking ? "Verifying…" : "Unlock"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
