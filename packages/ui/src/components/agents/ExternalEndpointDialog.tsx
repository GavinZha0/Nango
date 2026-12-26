import { useEffect, useState, type FormEvent } from "react";
import type {
  ExternalEndpointConfig,
  ExternalExecutorKind,
  PublicCredentialRecord,
  RestPreset,
} from "@nango/shared";
import { Trash2, X } from "lucide-react";
import { api } from "../../lib/api";

interface ExternalEndpointDialogProps {
  initial?: ExternalEndpointConfig | null;
  onClose: () => void;
  onSaved: (endpointId: string) => Promise<void>;
  onDeleted?: (endpointId: string) => Promise<void>;
}

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;

const URL_PLACEHOLDERS: Record<string, string> = {
  a2a: "http://127.0.0.1:7777/a2a/agents/{agentId}",
  agui: "http://127.0.0.1:7777/agents/{agentId}/agui",
  agno: "http://127.0.0.1:7777",
  mastra: "http://127.0.0.1:4111",
  dify: "https://api.dify.ai/v1/chat-messages",
  generic: "https://api.example.com/v1/agents/{agentId}",
};

export function ExternalEndpointDialog({
  initial,
  onClose,
  onSaved,
  onDeleted,
}: ExternalEndpointDialogProps) {
  const isEdit = Boolean(initial);
  const [id, setId] = useState(initial?.id ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [kind, setKind] = useState<ExternalExecutorKind>(initial?.kind ?? "a2a");
  const [preset, setPreset] = useState<RestPreset>(initial?.preset ?? "agno");
  const [urlTemplate, setUrlTemplate] = useState(initial?.urlTemplate ?? "");
  const [agentIdsText, setAgentIdsText] = useState(initial?.agentIds.join(", ") ?? "");
  const [credentialRef, setCredentialRef] = useState(initial?.credentialRef ?? "");
  const [syncTimeoutSec, setSyncTimeoutSec] = useState(initial?.syncTimeoutSec ?? 300);
  const [allowPrivateNetwork, setAllowPrivateNetwork] = useState(
    initial?.allowPrivateNetwork ?? true,
  );
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [description, setDescription] = useState(initial?.description ?? "");

  const [agentCreds, setAgentCreds] = useState<PublicCredentialRecord[]>([]);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    api
      .listCredentials()
      .then((res) => {
        if (active) setAgentCreds(res.items.filter((c) => c.serviceType === "agent"));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const needsAgentIds = kind === "a2a" || kind === "agui";
  const urlPlaceholder =
    kind === "rest"
      ? (URL_PLACEHOLDERS[preset] ?? URL_PLACEHOLDERS.generic)
      : URL_PLACEHOLDERS[kind];

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const cleanId = id.trim();
    if (!SAFE_ID.test(cleanId)) {
      setError("Endpoint ID must start with a letter/digit and use only letters, digits, _ or -.");
      return;
    }
    const cleanUrl = urlTemplate.trim();
    if (!cleanUrl) {
      setError("URL / Template is required.");
      return;
    }
    if (needsAgentIds && !cleanUrl.includes("{agentId}")) {
      setError("URL Template must include '{agentId}' for A2A and AG-UI endpoints.");
      return;
    }
    const agentIds = agentIdsText
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (needsAgentIds && agentIds.length === 0) {
      setError("Provide at least one Agent ID (comma-separated).");
      return;
    }

    setSaving(true);
    try {
      await api.saveExternalEndpoint(cleanId, {
        name: name.trim() || undefined,
        kind,
        ...(kind === "rest" ? { preset } : {}),
        urlTemplate: cleanUrl,
        agentIds,
        credentialRef: credentialRef.trim() || undefined,
        syncTimeoutSec: Number.isFinite(syncTimeoutSec) ? syncTimeoutSec : 300,
        allowPrivateNetwork,
        enabled,
        description: description.trim() || undefined,
      });
      await onSaved(cleanId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save endpoint");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!initial) return;
    if (!window.confirm(`Delete external endpoint '${initial.name ?? initial.id}'?`)) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteExternalEndpoint(initial.id);
      if (onDeleted) await onDeleted(initial.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete endpoint");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-lg rounded-xl border border-border bg-card shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold">
            {isEdit ? `Edit Endpoint (${initial!.id})` : "Add External Agent Endpoint"}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 p-4 text-xs">
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
              {error}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-muted-foreground">Endpoint ID</span>
              <input
                required
                disabled={isEdit}
                value={id}
                onChange={(e) => setId(e.target.value)}
                placeholder="e.g. local-agno-a2a"
                className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none disabled:opacity-60"
              />
            </label>
            <label className="space-y-1">
              <span className="text-muted-foreground">Display Name</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Optional label"
                className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none"
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-muted-foreground">Protocol</span>
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as ExternalExecutorKind)}
                className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none"
              >
                <option value="a2a">A2A (v1.0+)</option>
                <option value="agui">AG-UI (SSE)</option>
                <option value="rest">REST Platform</option>
              </select>
            </label>
            {kind === "rest" ? (
              <label className="space-y-1">
                <span className="text-muted-foreground">REST Preset</span>
                <select
                  value={preset}
                  onChange={(e) => setPreset(e.target.value as RestPreset)}
                  className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none"
                >
                  <option value="agno">Agno (AgentOS)</option>
                  <option value="mastra">Mastra</option>
                  <option value="dify">Dify</option>
                  <option value="generic">Generic REST</option>
                </select>
              </label>
            ) : (
              <label className="space-y-1">
                <span className="text-muted-foreground">Timeout (sec)</span>
                <input
                  type="number"
                  min={5}
                  max={3600}
                  value={syncTimeoutSec}
                  onChange={(e) => setSyncTimeoutSec(parseInt(e.target.value, 10) || 300)}
                  className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none"
                />
              </label>
            )}
          </div>

          <label className="block space-y-1">
            <span className="text-muted-foreground">
              {needsAgentIds ? "URL Template (must include {agentId})" : "Base / Endpoint URL"}
            </span>
            <input
              required
              value={urlTemplate}
              onChange={(e) => setUrlTemplate(e.target.value)}
              placeholder={urlPlaceholder}
              className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-muted-foreground">
              {needsAgentIds
                ? "Agent IDs (comma-separated, required)"
                : "Agent IDs (optional — leave blank to auto-discover for Agno/Mastra)"}
            </span>
            <input
              value={agentIdsText}
              onChange={(e) => setAgentIdsText(e.target.value)}
              placeholder="test_agent, code_agent"
              className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-muted-foreground">Agent Credential (optional)</span>
            <select
              value={credentialRef}
              onChange={(e) => setCredentialRef(e.target.value)}
              className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none"
            >
              <option value="">None (anonymous / local endpoint)</option>
              {agentCreds.map((c) => (
                <option key={c.id} value={c.name}>
                  {c.name} ({c.authType})
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-muted-foreground">Description (optional)</span>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Short note about this external platform"
              className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none"
            />
          </label>

          <div className="flex items-center gap-5 pt-1 text-muted-foreground">
            <label className="inline-flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              <span>Enabled</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={allowPrivateNetwork}
                onChange={(e) => setAllowPrivateNetwork(e.target.checked)}
              />
              <span>Allow localhost / private LAN</span>
            </label>
          </div>

          <div className="flex items-center justify-between border-t border-border pt-3">
            <div>
              {isEdit && (
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => void handleDelete()}
                  className="flex items-center gap-1 rounded-md border border-destructive/40 px-2.5 py-1.5 text-destructive hover:bg-destructive/10 disabled:opacity-40"
                >
                  <Trash2 className="h-3.5 w-3.5" /> Delete
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-md border border-border px-3 py-1.5 hover:bg-accent"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-md bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
              >
                {saving ? "Saving…" : "Save & Discover"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
