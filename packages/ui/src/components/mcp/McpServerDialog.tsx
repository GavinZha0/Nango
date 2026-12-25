// Unified Add / Edit MCP Server modal dialog (supports stdio, streamable-http, and openapi).
import { useEffect, useState, type FormEvent } from "react";
import type { McpServerConfig, PublicCredentialRecord } from "@nango/shared";
import { X } from "lucide-react";
import { api } from "../../lib/api";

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
  const [transport, setTransport] = useState<McpServerConfig["transport"]>(
    existing?.transport ?? "streamable-http",
  );
  const [url, setUrl] = useState(existing?.url ?? "");
  const [command, setCommand] = useState(existing?.command ?? "");
  const [argsText, setArgsText] = useState((existing?.args ?? []).join(" "));
  const [specSource, setSpecSource] = useState(existing?.specUrl ?? existing?.specPath ?? "");
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? "");
  const [prefix, setPrefix] = useState(existing?.prefix ?? "");
  const [credentialRef, setCredentialRef] = useState(existing?.credentialRef ?? "");
  const [readOnlyOnly, setReadOnlyOnly] = useState(existing?.readOnlyOnly ?? false);
  const [credentials, setCredentials] = useState<PublicCredentialRecord[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
    if (!serverId) {
      setError("Server ID is required");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = {
        transport,
        enabled: existing?.enabled ?? true,
        ...(group.trim() ? { group: group.trim() } : {}),
        ...(prefix.trim() ? { prefix: prefix.trim() } : {}),
        ...(credentialRef ? { credentialRef } : {}),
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
        payload.readOnlyOnly = readOnlyOnly;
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

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5 px-5 py-4 text-xs">
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
              {error}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className="font-medium text-muted-foreground">ID *</span>
              <input
                value={id}
                disabled={isEdit}
                onChange={(e) => setId(e.target.value)}
                placeholder="e.g. playwright"
                className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-xs disabled:opacity-60"
              />
            </label>
            <label className="block space-y-1">
              <span className="font-medium text-muted-foreground">Group</span>
              <input
                list="mcp-group-list"
                value={group}
                onChange={(e) => setGroup(e.target.value)}
                placeholder="Default"
                className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
              />
              <datalist id="mcp-group-list">
                {existingGroups.map((g) => (
                  <option key={g} value={g} />
                ))}
              </datalist>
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
              <span className="font-medium text-muted-foreground">Tool Prefix</span>
              <input
                value={prefix}
                onChange={(e) => setPrefix(e.target.value)}
                placeholder={id || "optional"}
                className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-xs"
              />
            </label>
          </div>

          {transport === "streamable-http" && (
            <label className="block space-y-1">
              <span className="font-medium text-muted-foreground">Server URL *</span>
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="http://localhost:7693/mcp"
                className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-xs"
              />
            </label>
          )}

          {transport === "stdio" && (
            <div className="space-y-3">
              <label className="block space-y-1">
                <span className="font-medium text-muted-foreground">Command *</span>
                <input
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder="npx"
                  className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-xs"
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
                  OpenAPI Spec (URL or Local Path) *
                </span>
                <input
                  value={specSource}
                  onChange={(e) => setSpecSource(e.target.value)}
                  placeholder="https://petstore3.swagger.io/api/v3/openapi.json"
                  className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-xs"
                />
              </label>
              <label className="block space-y-1">
                <span className="font-medium text-muted-foreground">Base URL (optional)</span>
                <input
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="Auto-resolved from spec servers[0].url"
                  className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-xs"
                />
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={readOnlyOnly}
                  onChange={(e) => setReadOnlyOnly(e.target.checked)}
                />
                <span>Import read-only (GET/HEAD) endpoints only</span>
              </label>
            </div>
          )}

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
