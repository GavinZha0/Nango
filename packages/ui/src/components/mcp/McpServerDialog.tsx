// Unified Add / Edit MCP Server modal dialog (supports stdio, streamable-http, and openapi).
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { McpServerConfig, PublicCredentialRecord } from "@nango/shared";
import { Plus, Trash2, X } from "lucide-react";
import { api } from "../../lib/api";

function RequiredStar() {
  return <span className="ml-0.5 text-destructive">*</span>;
}

interface McpServerDialogProps {
  existing?: McpServerConfig;
  existingGroups: string[];
  onClose: () => void;
  onSaved: (server: McpServerConfig) => void;
}

export function McpServerDialog({
  existing,
  existingGroups,
  onClose,
  onSaved,
}: McpServerDialogProps) {
  const isEdit = Boolean(existing);
  const [id, setId] = useState(existing?.id ?? "");
  const [group, setGroup] = useState(existing?.group ?? "");
  const [customGroup, setCustomGroup] = useState(false);
  const [transport, setTransport] = useState<McpServerConfig["transport"]>(
    existing?.transport ?? "streamable-http",
  );
  const [url, setUrl] = useState(existing?.url ?? "");
  const [command, setCommand] = useState(existing?.command ?? "");
  const [argsText, setArgsText] = useState((existing?.args ?? []).join(" "));
  const [specSource, setSpecSource] = useState(existing?.specUrl ?? existing?.specPath ?? "");
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? "");
  const [credentialRef, setCredentialRef] = useState(existing?.credentialRef ?? "");
  const [toolFilterText, setToolFilterText] = useState((existing?.toolFilter ?? []).join(", "));
  const [headerRows, setHeaderRows] = useState<Array<{ key: string; value: string }>>(() =>
    Object.entries(existing?.headers ?? {}).map(([key, value]) => ({ key, value })),
  );
  const [credentials, setCredentials] = useState<PublicCredentialRecord[]>([]);
  const [missingFields, setMissingFields] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idRef = useRef<HTMLInputElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const cmdRef = useRef<HTMLInputElement>(null);
  const specRef = useRef<HTMLInputElement>(null);

  function clearMissing(field: string) {
    if (!missingFields.has(field)) return;
    setMissingFields((prev) => {
      const next = new Set(prev);
      next.delete(field);
      return next;
    });
  }

  function inputClass(field: string, extra = ""): string {
    const invalid = missingFields.has(field);
    return `w-full rounded-md border bg-card px-2.5 py-1.5 text-xs outline-none transition ${
      invalid ? "border-destructive ring-1 ring-destructive/40" : "border-border"
    } ${extra}`;
  }

  useEffect(() => {
    void api
      .listCredentials()
      .then((res) =>
        setCredentials(
          res.items.filter((c) => c.serviceType === "mcp" || c.serviceType === "openapi"),
        ),
      )
      .catch(() => {});
  }, []);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const serverId = id.trim();
    const missing = new Set<string>();
    if (!serverId) missing.add("id");
    if (transport === "streamable-http" && !url.trim()) missing.add("url");
    if (transport === "stdio" && !command.trim()) missing.add("command");
    if (transport === "openapi" && !specSource.trim()) missing.add("spec");
    if (missing.size > 0) {
      setMissingFields(missing);
      if (missing.has("id")) idRef.current?.focus();
      else if (missing.has("url")) urlRef.current?.focus();
      else if (missing.has("command")) cmdRef.current?.focus();
      else if (missing.has("spec")) specRef.current?.focus();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const parsedFilter = toolFilterText
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const customHeaders: Record<string, string> = {};
      if (transport !== "stdio") {
        for (const row of headerRows) {
          const k = row.key.trim();
          if (k) customHeaders[k] = row.value;
        }
      }
      const payload: Record<string, unknown> = {
        ...(existing?.maxResponseChars ? { maxResponseChars: existing.maxResponseChars } : {}),
        transport,
        enabled: existing?.enabled ?? true,
        ...(group.trim() ? { group: group.trim() } : {}),
        ...(credentialRef ? { credentialRef } : {}),
        ...(parsedFilter.length > 0 ? { toolFilter: parsedFilter } : {}),
        ...(Object.keys(customHeaders).length > 0 ? { headers: customHeaders } : {}),
      };
      if (transport === "stdio") {
        payload.command = command.trim();
        payload.args = argsText.trim() ? argsText.trim().split(/\s+/) : [];
      } else if (transport === "streamable-http") {
        payload.url = url.trim();
      } else {
        const trimmedSpec = specSource.trim();
        if (/^https?:\/\//i.test(trimmedSpec)) payload.specUrl = trimmedSpec;
        else if (trimmedSpec) payload.specPath = trimmedSpec;
        if (baseUrl.trim()) payload.baseUrl = baseUrl.trim();
      }
      const { item } = await api.saveMcpServer(serverId, payload);
      onSaved(item);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save server");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-lg rounded-xl border border-border bg-background shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <h2 className="text-sm font-semibold">
            {isEdit ? `Edit MCP Server (${existing?.id})` : "Add MCP Server"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          noValidate
          onSubmit={(e) => void handleSubmit(e)}
          className="space-y-3.5 px-5 py-4 text-xs"
        >
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
              {error}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className="font-medium text-muted-foreground">
                Name
                <RequiredStar />
              </span>
              <input
                ref={idRef}
                value={id}
                disabled={isEdit}
                onChange={(e) => {
                  setId(e.target.value);
                  clearMissing("id");
                }}
                placeholder="unique id (e.g. playwright)"
                className={inputClass("id", "font-mono disabled:opacity-60")}
              />
            </label>
            <label className="block space-y-1">
              <span className="font-medium text-muted-foreground">Group</span>
              {customGroup ? (
                <div className="flex items-center gap-1">
                  <input
                    autoFocus
                    value={group}
                    onChange={(e) => setGroup(e.target.value)}
                    placeholder="New group name"
                    className="min-w-0 flex-1 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
                  />
                  <button
                    type="button"
                    title="Back to list"
                    onClick={() => {
                      setCustomGroup(false);
                      setGroup("");
                    }}
                    className="rounded-md border border-border p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <select
                  value={group}
                  onChange={(e) => {
                    if (e.target.value === "__new__") {
                      setCustomGroup(true);
                      setGroup("");
                    } else {
                      setGroup(e.target.value);
                    }
                  }}
                  className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
                >
                  <option value="">Default</option>
                  {existingGroups.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                  <option value="__new__">+ New group…</option>
                </select>
              )}
            </label>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className="font-medium text-muted-foreground">Transport</span>
              <select
                value={transport}
                onChange={(e) => setTransport(e.target.value as McpServerConfig["transport"])}
                className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
              >
                <option value="streamable-http">Streamable HTTP</option>
                <option value="stdio">Stdio (Local Process)</option>
                <option value="openapi">OpenAPI 3.0+</option>
              </select>
            </label>
            <label className="block space-y-1">
              <span className="font-medium text-muted-foreground">Credential</span>
              <select
                value={credentialRef}
                onChange={(e) => setCredentialRef(e.target.value)}
                className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
              >
                <option value="">None</option>
                {credentials.map((c) => (
                  <option key={c.id} value={c.name}>
                    {c.name} ({c.serviceType} · {c.authType})
                  </option>
                ))}
              </select>
            </label>
          </div>

          {transport === "streamable-http" && (
            <label className="block space-y-1">
              <span className="font-medium text-muted-foreground">
                Server URL
                <RequiredStar />
              </span>
              <input
                ref={urlRef}
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  clearMissing("url");
                }}
                placeholder="http://localhost:7693/mcp"
                className={inputClass("url", "font-mono")}
              />
            </label>
          )}

          {transport === "stdio" && (
            <div className="space-y-3">
              <label className="block space-y-1">
                <span className="font-medium text-muted-foreground">
                  Command
                  <RequiredStar />
                </span>
                <input
                  ref={cmdRef}
                  value={command}
                  onChange={(e) => {
                    setCommand(e.target.value);
                    clearMissing("command");
                  }}
                  placeholder="npx"
                  className={inputClass("command", "font-mono")}
                />
              </label>
              <label className="block space-y-1">
                <span className="font-medium text-muted-foreground">Arguments</span>
                <input
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder="-y @playwright/mcp@latest"
                  className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-xs"
                />
              </label>
            </div>
          )}

          {transport === "openapi" && (
            <div className="space-y-3">
              <label className="block space-y-1">
                <span className="font-medium text-muted-foreground">
                  OpenAPI Spec (URL or Local Path)
                  <RequiredStar />
                </span>
                <input
                  ref={specRef}
                  value={specSource}
                  onChange={(e) => {
                    setSpecSource(e.target.value);
                    clearMissing("spec");
                  }}
                  placeholder="https://petstore3.swagger.io/api/v3/openapi.json"
                  className={inputClass("spec", "font-mono")}
                />
              </label>
              <label className="block space-y-1">
                <span className="font-medium text-muted-foreground">Base URL</span>
                <input
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="Auto-resolved from spec servers[0].url"
                  className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-xs"
                />
              </label>
            </div>
          )}

          <label className="block space-y-1">
            <span className="font-medium text-muted-foreground">Tool Filter</span>
            <input
              value={toolFilterText}
              onChange={(e) => setToolFilterText(e.target.value)}
              placeholder="e.g. get_*, /v1/orders, GET, read-only, !delete_*"
              className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-xs"
            />
          </label>

          {transport !== "stdio" && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-medium text-muted-foreground">Custom Headers</span>
                <button
                  type="button"
                  onClick={() => setHeaderRows((prev) => [...prev, { key: "", value: "" }])}
                  className="flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <Plus className="h-3 w-3" />
                  <span>Add Header</span>
                </button>
              </div>
              {headerRows.length > 0 && (
                <div className="space-y-1.5">
                  {headerRows.map((row, idx) => (
                    <div key={idx} className="flex items-center gap-1.5">
                      <input
                        value={row.key}
                        onChange={(e) =>
                          setHeaderRows((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)),
                          )
                        }
                        placeholder="Header-Name"
                        className="w-2/5 rounded-md border border-border bg-card px-2 py-1 font-mono text-xs"
                      />
                      <input
                        value={row.value}
                        onChange={(e) =>
                          setHeaderRows((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)),
                          )
                        }
                        placeholder="value"
                        className="min-w-0 flex-1 rounded-md border border-border bg-card px-2 py-1 font-mono text-xs"
                      />
                      <button
                        type="button"
                        title="Remove"
                        onClick={() => setHeaderRows((prev) => prev.filter((_, i) => i !== idx))}
                        className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-destructive"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-md bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
