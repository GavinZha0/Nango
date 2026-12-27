// Two-column (4:6) DataSource Editor with connection testing, table discovery, and badge policies.
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  alphabeticCompare,
  type DataSourceConfig,
  type DatabaseProvider,
  type PublicCredentialRecord,
} from "@nango/shared";
import {
  ArrowLeft,
  CheckCircle2,
  Database,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { api, type DataSourceTestResultDto } from "../../lib/api";
import { useWorkbenchStore } from "../../store/workbench";
import { DeleteConfirmDialog } from "../DeleteConfirmDialog";

const DB_PROVIDERS: ReadonlyArray<{
  id: DatabaseProvider;
  label: string;
  defaultPort: number;
}> = [
  { id: "postgres", label: "PostgreSQL", defaultPort: 5432 },
  { id: "mysql", label: "MySQL", defaultPort: 3306 },
  { id: "mariadb", label: "MariaDB", defaultPort: 3306 },
  { id: "sqlite", label: "SQLite (Local File)", defaultPort: 0 },
];

interface DataSourceEditorProps {
  sourceId?: string;
  source?: DataSourceConfig;
}

function generateUniqueSourceId(name: string, existingIds: ReadonlySet<string>): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const base =
    slug && /^[a-z0-9]/.test(slug) ? slug : `ds-${Math.random().toString(36).slice(2, 8)}`;
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `ds-${Date.now().toString(36)}`;
}

function RequiredStar() {
  return <span className="ml-0.5 text-destructive">*</span>;
}

function TableBadgeInput({
  label,
  placeholder,
  emptyHint,
  items,
  variant,
  onChange,
}: {
  label: string;
  placeholder: string;
  emptyHint: string;
  items: string[];
  variant: "allow" | "deny";
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState("");

  function addTables(raw: string) {
    const candidates = raw
      .split(/[\r\n,;]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (candidates.length === 0) return;
    const existing = new Set(items);
    const merged = [...items];
    for (const c of candidates) {
      if (!existing.has(c)) {
        existing.add(c);
        merged.push(c);
      }
    }
    setDraft("");
    onChange(merged);
  }

  const badgeClass =
    variant === "deny"
      ? "border-destructive/35 bg-destructive/10 text-foreground"
      : "border-emerald-500/35 bg-emerald-500/10 text-foreground";

  return (
    <div className="space-y-2">
      <span className="block text-muted-foreground">{label}</span>
      <div className="flex items-center gap-1.5">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addTables(draft);
            }
          }}
          onPaste={(e) => {
            const pasted = e.clipboardData.getData("text");
            if (/[\n,;]/.test(pasted)) {
              e.preventDefault();
              addTables(pasted);
            }
          }}
          placeholder={placeholder}
          className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none focus:border-indigo-400"
        />
        <button
          type="button"
          onClick={() => addTables(draft)}
          disabled={!draft.trim()}
          className="flex h-8 shrink-0 items-center gap-1 rounded-md border border-border px-2.5 text-xs hover:bg-accent disabled:opacity-40"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>Add</span>
        </button>
      </div>

      {items.length === 0 ? (
        <p className="rounded-md border border-dashed border-border/60 px-3 py-2 text-[11px] text-muted-foreground">
          {emptyHint}
        </p>
      ) : (
        <div className="flex flex-wrap gap-1.5 rounded-md border border-border/60 bg-muted/15 p-2.5">
          {items.map((tbl) => (
            <span
              key={tbl}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] ${badgeClass}`}
            >
              <span>{tbl}</span>
              <button
                type="button"
                onClick={() => onChange(items.filter((x) => x !== tbl))}
                title={`Remove ${tbl}`}
                aria-label={`Remove ${tbl}`}
                className="rounded p-0.5 opacity-70 transition hover:bg-background/40 hover:opacity-100"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function DataSourceEditor({ sourceId, source }: DataSourceEditorProps) {
  const { workspace, refreshWorkspace, selectItem } = useWorkbenchStore();
  const isNew = !sourceId || !source;

  const [name, setName] = useState(source?.name ?? "");
  const [description, setDescription] = useState(source?.description ?? "");
  const [provider, setProvider] = useState<DatabaseProvider>(source?.provider ?? "postgres");
  const [host, setHost] = useState(source?.host ?? "127.0.0.1");
  const [port, setPort] = useState(String(source?.port ?? 5432));
  const [database, setDatabase] = useState(source?.database ?? "");
  const [credentialRef, setCredentialRef] = useState(source?.credentialRef ?? "");
  const [ssl, setSsl] = useState(source?.ssl ?? false);
  const [enabled, setEnabled] = useState(source?.enabled ?? true);
  const [readOnly, setReadOnly] = useState(source?.readOnly ?? true);
  const [maxRows, setMaxRows] = useState(String(source?.maxRows ?? 500_000));
  const [timeoutSec, setTimeoutSec] = useState(String(source?.timeoutSec ?? 60));
  const [tableDenylist, setTableDenylist] = useState<string[]>(() => [
    ...(source?.tableDenylist ?? []),
  ]);
  const [tableAllowlist, setTableAllowlist] = useState<string[]>(() => [
    ...(source?.tableAllowlist ?? []),
  ]);

  const [credentials, setCredentials] = useState<PublicCredentialRecord[]>([]);
  const [missingFields, setMissingFields] = useState<Set<string>>(() => new Set());
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<DataSourceTestResultDto | null>(null);
  const [fetchingTables, setFetchingTables] = useState(false);
  const [discoveredTables, setDiscoveredTables] = useState<string[]>([]);
  const [tablesFetchedAt, setTablesFetchedAt] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameRef = useRef<HTMLInputElement>(null);
  const hostRef = useRef<HTMLInputElement>(null);
  const portRef = useRef<HTMLInputElement>(null);
  const dbRef = useRef<HTMLInputElement>(null);
  const credRef = useRef<HTMLSelectElement>(null);

  const isSqlite = provider === "sqlite";

  useEffect(() => {
    let active = true;
    api
      .listCredentials()
      .then((res) => {
        if (!active) return;
        setCredentials(
          res.items
            .filter((c) => c.authType === "basic_auth")
            .sort((a, b) => alphabeticCompare(a.name, b.name)),
        );
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!sourceId || isNew) return;
    let active = true;
    api
      .getDataSourceTablesSnapshot(sourceId)
      .then((res) => {
        if (!active) return;
        setDiscoveredTables(res.tables);
        setTablesFetchedAt(res.fetchedAt);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [sourceId, isNew]);

  const matchedCred = useMemo(
    () => credentials.find((c) => c.name === credentialRef || c.id === credentialRef),
    [credentials, credentialRef],
  );

  function clearMissing(field: string) {
    if (!missingFields.has(field)) return;
    setMissingFields((prev) => {
      const next = new Set(prev);
      next.delete(field);
      return next;
    });
  }

  function inputClass(field: string, extra = ""): string {
    return `w-full rounded-md border bg-background px-2.5 text-xs outline-none transition ${
      missingFields.has(field)
        ? "border-destructive ring-1 ring-destructive/40"
        : "border-input focus:border-indigo-400"
    } ${extra}`;
  }

  function validateConnectionFields(requireName: boolean): boolean {
    const missing = new Set<string>();
    if (requireName && !name.trim()) missing.add("name");
    if (!database.trim()) missing.add("database");
    if (!isSqlite) {
      if (!host.trim()) missing.add("host");
      const portNum = Number(port);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) missing.add("port");
      if (!(matchedCred?.name ?? credentialRef).trim()) missing.add("credentialRef");
    }
    if (missing.size > 0) {
      setMissingFields(missing);
      if (missing.has("name")) nameRef.current?.focus();
      else if (missing.has("host")) hostRef.current?.focus();
      else if (missing.has("port")) portRef.current?.focus();
      else if (missing.has("database")) dbRef.current?.focus();
      else if (missing.has("credentialRef")) credRef.current?.focus();
      return false;
    }
    return true;
  }

  function buildPayload(): Partial<Omit<DataSourceConfig, "id">> {
    return {
      name: name.trim(),
      description: description.trim() || undefined,
      enabled,
      kind: "database",
      provider,
      host: isSqlite ? undefined : host.trim(),
      port: isSqlite ? undefined : Number(port),
      database: database.trim(),
      credentialRef: isSqlite ? undefined : (matchedCred?.name ?? credentialRef).trim(),
      ssl: isSqlite ? false : ssl,
      readOnly,
      tableAllowlist,
      tableDenylist,
      maxRows: Math.max(1, Math.min(5_000_000, Number(maxRows) || 500_000)),
      timeoutSec: Math.max(1, Math.min(600, Number(timeoutSec) || 60)),
    };
  }

  async function handleTest() {
    setError(null);
    setTestResult(null);
    if (!validateConnectionFields(false)) return;
    setTesting(true);
    try {
      const res = await api.testDataSource(buildPayload());
      setTestResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to test connection");
    } finally {
      setTesting(false);
    }
  }

  async function handleFetchTables() {
    setError(null);
    if (!validateConnectionFields(false)) return;
    setFetchingTables(true);
    try {
      const res = await api.fetchDataSourceTables({
        ...buildPayload(),
        ...(isNew ? {} : { id: sourceId }),
      });
      setDiscoveredTables(res.tables);
      setTablesFetchedAt(res.fetchedAt);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to fetch tables");
    } finally {
      setFetchingTables(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!validateConnectionFields(true)) return;
    const existingIds = new Set((workspace?.dataSources ?? []).map((s) => s.id));
    const targetId = isNew ? generateUniqueSourceId(name.trim(), existingIds) : sourceId!;
    setSaving(true);
    try {
      const res = await api.saveDataSource(targetId, buildPayload());
      await refreshWorkspace();
      if (isNew) selectItem(res.item.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save data source");
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmDelete() {
    if (!sourceId) return;
    setDeleting(true);
    try {
      await api.deleteDataSource(sourceId);
      setDeleteOpen(false);
      await refreshWorkspace();
      selectItem(null);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
      {/* Top Bar */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => selectItem(null)}
            title="Back"
            className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          <Database className="h-4 w-4 shrink-0 text-sky-400" />
          <h1 className="truncate text-sm font-semibold">
            {isNew ? "New Data Source" : source.name}
            {!isNew && (
              <span className="ml-1.5 font-mono text-[11px] font-normal text-muted-foreground">
                ({source.id})
              </span>
            )}
          </h1>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 text-xs">
          <button
            type="button"
            disabled={testing}
            onClick={() => void handleTest()}
            className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 hover:bg-accent disabled:opacity-40"
          >
            <Plug className="h-3 w-3" />
            <span>{testing ? "Testing…" : "Test Connection"}</span>
          </button>
          <button
            type="submit"
            form="datasource-form"
            disabled={saving}
            className="flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            <Save className="h-3.5 w-3.5" />
            <span>{saving ? "Saving…" : "Save"}</span>
          </button>
          {!isNew && (
            <button
              type="button"
              onClick={() => setDeleteOpen(true)}
              title="Delete data source"
              className="rounded-md border border-border p-1.5 text-muted-foreground hover:border-destructive/50 hover:text-destructive"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="mx-4 mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      <form
        id="datasource-form"
        noValidate
        onSubmit={(e) => void handleSubmit(e)}
        className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-[2fr_3fr] lg:overflow-hidden"
      >
        {/* LEFT COLUMN (40%) — Connection & Limits */}
        <div className="space-y-4 overflow-y-auto border-border/60 p-5 text-xs lg:border-r">
          <label className="block space-y-1">
            <span className="text-muted-foreground">
              Name
              <RequiredStar />
            </span>
            <input
              ref={nameRef}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                clearMissing("name");
              }}
              placeholder="e.g. Prod Analytics PG"
              className={inputClass("name", "h-8")}
            />
          </label>

          <label className="block space-y-1">
            <span className="text-muted-foreground">Description</span>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Business domain notes injected into agent prompt"
              className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus:border-indigo-400"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-muted-foreground">
              Database Engine
              <RequiredStar />
            </span>
            <select
              value={provider}
              onChange={(e) => {
                const next = e.target.value as DatabaseProvider;
                setProvider(next);
                const meta = DB_PROVIDERS.find((p) => p.id === next);
                if (meta && meta.defaultPort > 0) setPort(String(meta.defaultPort));
                setTestResult(null);
                setDiscoveredTables([]);
              }}
              className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus:border-indigo-400"
            >
              {DB_PROVIDERS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>

          {!isSqlite && (
            <div className="grid grid-cols-3 gap-3">
              <label className="col-span-2 block space-y-1">
                <span className="text-muted-foreground">
                  Host
                  <RequiredStar />
                </span>
                <input
                  ref={hostRef}
                  value={host}
                  onChange={(e) => {
                    setHost(e.target.value);
                    clearMissing("host");
                  }}
                  placeholder="10.0.8.20"
                  className={inputClass("host", "h-8 font-mono")}
                />
              </label>
              <label className="block space-y-1">
                <span className="text-muted-foreground">
                  Port
                  <RequiredStar />
                </span>
                <input
                  ref={portRef}
                  type="number"
                  min={1}
                  max={65535}
                  value={port}
                  onChange={(e) => {
                    setPort(e.target.value);
                    clearMissing("port");
                  }}
                  className={inputClass("port", "h-8 font-mono")}
                />
              </label>
            </div>
          )}

          <label className="block space-y-1">
            <span className="text-muted-foreground">
              {isSqlite ? "SQLite File Path" : "Database Name"}
              <RequiredStar />
            </span>
            <input
              ref={dbRef}
              value={database}
              onChange={(e) => {
                setDatabase(e.target.value);
                clearMissing("database");
              }}
              placeholder={isSqlite ? "C:/data/analytics.db or ./sample.sqlite" : "analytics"}
              className={inputClass("database", "h-8 font-mono")}
            />
          </label>

          {!isSqlite && (
            <label className="block space-y-1">
              <span className="text-muted-foreground">
                Credential
                <RequiredStar />
              </span>
              <select
                ref={credRef}
                value={matchedCred?.name ?? credentialRef}
                onChange={(e) => {
                  setCredentialRef(e.target.value);
                  clearMissing("credentialRef");
                }}
                className={inputClass("credentialRef", "h-8")}
              >
                <option value="" disabled>
                  {credentials.length === 0
                    ? "No Basic Auth credentials — add one in Credentials first"
                    : "Select credential…"}
                </option>
                {credentials.map((c) => (
                  <option key={c.id} value={c.name}>
                    {c.name} ({c.metadata.username ?? "basic_auth"})
                  </option>
                ))}
              </select>
            </label>
          )}

          {testResult && (
            <div
              className={`flex items-start gap-2 rounded-md border px-2.5 py-2 text-[11px] ${
                testResult.ok
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400"
                  : "border-destructive/40 bg-destructive/10 text-destructive"
              }`}
            >
              {testResult.ok ? (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              ) : (
                <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              )}
              <p>
                {testResult.ok
                  ? `Connected in ${testResult.latencyMs}ms (${testResult.tableCount ?? 0} tables found).`
                  : (testResult.error ?? "Connection failed")}
              </p>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className="text-muted-foreground">Max Rows</span>
              <input
                type="number"
                min={1}
                max={5000000}
                value={maxRows}
                onChange={(e) => setMaxRows(e.target.value)}
                className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none focus:border-indigo-400"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-muted-foreground">Timeout (sec)</span>
              <input
                type="number"
                min={1}
                max={600}
                value={timeoutSec}
                onChange={(e) => setTimeoutSec(e.target.value)}
                className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none focus:border-indigo-400"
              />
            </label>
          </div>

          <div className="space-y-2 rounded-md border border-border/60 bg-muted/20 p-3">
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              <span>Enabled</span>
            </label>
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={readOnly}
                onChange={(e) => setReadOnly(e.target.checked)}
              />
              <div>
                <div>Read only</div>
              </div>
            </label>
            {!isSqlite && (
              <label className="flex cursor-pointer items-center gap-2">
                <input type="checkbox" checked={ssl} onChange={(e) => setSsl(e.target.checked)} />
                <span>Use TLS / SSL</span>
              </label>
            )}
          </div>
        </div>

        {/* RIGHT COLUMN (60%) — Table Access Policies & Discovery */}
        <div className="space-y-5 overflow-y-auto p-5 text-xs">
          <TableBadgeInput
            label="Denied Tables (always takes precedence)"
            placeholder="e.g. users_pii, audit_secrets (press Enter)"
            emptyHint="No denied tables configured."
            items={tableDenylist}
            variant="deny"
            onChange={setTableDenylist}
          />

          <div className="pt-4">
            <TableBadgeInput
              label="Allowed Tables (empty = allow all non-denied tables)"
              placeholder="e.g. orders, customers, products (press Enter)"
              emptyHint="Empty — all tables except Denied Tables can be queried."
              items={tableAllowlist}
              variant="allow"
              onChange={setTableAllowlist}
            />
          </div>

          <div className="rounded-md border border-border/60 bg-muted/20 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="font-medium text-foreground">
                  Discovered Tables
                  {discoveredTables.length > 0 ? ` (${discoveredTables.length})` : ""}
                </span>
                {tablesFetchedAt && (
                  <span className="font-mono text-[10px] text-muted-foreground">
                    Updated {new Date(tablesFetchedAt).toLocaleString()}
                  </span>
                )}
              </div>
              <button
                type="button"
                disabled={fetchingTables}
                onClick={() => void handleFetchTables()}
                className="flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[11px] hover:bg-accent disabled:opacity-40"
              >
                <RefreshCw className={`h-3 w-3 ${fetchingTables ? "animate-spin" : ""}`} />
                <span>{fetchingTables ? "Fetching…" : "Fetch Tables"}</span>
              </button>
            </div>
            {discoveredTables.length === 0 ? (
              <p className="mt-1.5 text-[11px] text-muted-foreground">
                Click Fetch Tables to inspect tables in this database and quickly add them to Deny
                or Allow lists.
              </p>
            ) : (
              <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-border/60 pt-2">
                {discoveredTables.map((tbl) => (
                  <span
                    key={tbl}
                    className="inline-flex items-center gap-1 rounded border border-border/70 bg-background/80 px-2 py-0.5 font-mono text-[11px]"
                  >
                    <span>{tbl}</span>
                    <button
                      type="button"
                      title={`Deny ${tbl}`}
                      onClick={() => {
                        if (!tableDenylist.includes(tbl)) setTableDenylist([...tableDenylist, tbl]);
                      }}
                      className="rounded px-1 text-[10px] text-destructive hover:bg-destructive/15"
                    >
                      -
                    </button>
                    <button
                      type="button"
                      title={`Allow ${tbl}`}
                      onClick={() => {
                        if (!tableAllowlist.includes(tbl))
                          setTableAllowlist([...tableAllowlist, tbl]);
                      }}
                      className="rounded px-1 text-[10px] text-emerald-500 hover:bg-emerald-500/15"
                    >
                      +
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      </form>

      <DeleteConfirmDialog
        open={deleteOpen}
        title="Delete data source"
        description={
          <>
            Delete data source <strong>{source?.name ?? sourceId}</strong>? This cannot be undone.
          </>
        }
        deleting={deleting}
        onCancel={() => setDeleteOpen(false)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </main>
  );
}
