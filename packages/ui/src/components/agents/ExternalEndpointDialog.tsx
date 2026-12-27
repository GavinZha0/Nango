import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  CliPreset,
  ExternalEndpointConfig,
  ExternalExecutorKind,
  PublicCredentialRecord,
  RestPreset,
} from "@nango/shared";
import { Trash2, X } from "lucide-react";
import { api } from "../../lib/api";
import { DeleteConfirmDialog } from "../DeleteConfirmDialog";

interface ExternalEndpointDialogProps {
  initial?: ExternalEndpointConfig | null;
  existingIds?: readonly string[];
  onClose: () => void;
  onSaved: (endpointId: string) => Promise<void>;
  onDeleted?: (endpointId: string) => Promise<void>;
}

const URL_PLACEHOLDERS: Record<string, string> = {
  a2a: "http://127.0.0.1:7777/a2a/agents/{agentId}",
  agui: "http://127.0.0.1:7777/agents/{agentId}/agui",
  agno: "http://127.0.0.1:7777",
  mastra: "http://127.0.0.1:4111",
  dify: "https://api.dify.ai/v1/chat-messages",
  generic: "https://api.example.com/v1/agents/{agentId}",
};

const CLI_DEFAULT_COMMANDS: Record<CliPreset, string> = {
  generic: "",
  antigravity: "agy",
  claude: "claude",
  codex: "codex",
  kimi: "kimi",
};

function parseArgsText(raw: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return out;
}

function formatArgsText(args?: readonly string[]): string {
  if (!args?.length) return "";
  return args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
}
function generateUniqueEndpointId(name: string, existingIds: ReadonlySet<string>): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  const base =
    slug && /^[a-z0-9]/.test(slug) ? slug : `endpoint-${Math.random().toString(36).slice(2, 8)}`;
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `endpoint-${Date.now().toString(36)}`;
}

function RequiredStar() {
  return <span className="ml-0.5 text-destructive">*</span>;
}

export function ExternalEndpointDialog({
  initial,
  existingIds = [],
  onClose,
  onSaved,
  onDeleted,
}: ExternalEndpointDialogProps) {
  const isEdit = Boolean(initial);
  const [name, setName] = useState(initial?.name ?? initial?.id ?? "");
  const [kind, setKind] = useState<ExternalExecutorKind>(initial?.kind ?? "a2a");
  const [preset, setPreset] = useState<RestPreset>(initial?.preset ?? "agno");
  const [cliPreset, setCliPreset] = useState<CliPreset>(initial?.cliPreset ?? "generic");
  const [urlTemplate, setUrlTemplate] = useState(initial?.urlTemplate ?? "");
  const [command, setCommand] = useState(initial?.command ?? "");
  const [argsText, setArgsText] = useState(formatArgsText(initial?.args));
  const [workingDir, setWorkingDir] = useState(initial?.workingDir ?? "");
  const [agentIdsText, setAgentIdsText] = useState(initial?.agentIds.join(", ") ?? "");
  const [credentialRef, setCredentialRef] = useState(initial?.credentialRef ?? "");
  const [syncTimeoutSec, setSyncTimeoutSec] = useState(initial?.syncTimeoutSec ?? 300);
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [description, setDescription] = useState(initial?.description ?? "");

  const [agentCreds, setAgentCreds] = useState<PublicCredentialRecord[]>([]);
  const [missingFields, setMissingFields] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameRef = useRef<HTMLInputElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const commandRef = useRef<HTMLInputElement>(null);
  const agentIdsRef = useRef<HTMLInputElement>(null);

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
    return `h-8 w-full rounded-md border bg-background px-2.5 text-xs outline-none transition ${
      invalid
        ? "border-destructive ring-1 ring-destructive/40"
        : "border-input focus:border-indigo-400"
    } ${extra}`;
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);

    const cleanName = name.trim();
    const cleanUrl = urlTemplate.trim();
    const cleanCommand = command.trim();
    const parsedArgs = parseArgsText(argsText);
    const agentIds = agentIdsText
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const missing = new Set<string>();
    if (!cleanName) missing.add("name");
    if (kind === "cli") {
      if (!cleanCommand) missing.add("command");
    } else {
      if (!cleanUrl) missing.add("url");
      if (needsAgentIds && agentIds.length === 0) missing.add("agentIds");
    }

    if (missing.size > 0) {
      setMissingFields(missing);
      if (missing.has("name")) nameRef.current?.focus();
      else if (missing.has("command")) commandRef.current?.focus();
      else if (missing.has("url")) urlRef.current?.focus();
      else if (missing.has("agentIds")) agentIdsRef.current?.focus();
      return;
    }

    if (needsAgentIds && !cleanUrl.includes("{agentId}")) {
      setMissingFields(new Set(["url"]));
      setError("Endpoint URL must include '{agentId}' for A2A and AG-UI endpoints.");
      urlRef.current?.focus();
      return;
    }

    const targetId = isEdit
      ? initial!.id
      : generateUniqueEndpointId(cleanName, new Set(existingIds));

    setSaving(true);
    try {
      await api.saveExternalEndpoint(targetId, {
        name: cleanName,
        kind,
        ...(kind === "rest" ? { preset } : {}),
        ...(kind === "cli"
          ? {
              cliPreset,
              command: cleanCommand,
              ...(parsedArgs.length > 0 ? { args: parsedArgs } : {}),
              ...(workingDir.trim() ? { workingDir: workingDir.trim() } : {}),
            }
          : {
              urlTemplate: cleanUrl,
              credentialRef: credentialRef.trim() || undefined,
            }),
        agentIds,
        syncTimeoutSec: Number.isFinite(syncTimeoutSec) ? syncTimeoutSec : 300,
        enabled,
        description: description.trim() || undefined,
      });
      await onSaved(targetId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save endpoint");
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmDelete() {
    if (!initial) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteExternalEndpoint(initial.id);
      setDeleteOpen(false);
      if (onDeleted) await onDeleted(initial.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete endpoint");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
        <div className="w-full max-w-lg rounded-xl border border-border bg-card shadow-2xl">
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <h2 className="text-sm font-semibold">
              {isEdit ? "Edit External Endpoint" : "Add External Endpoint"}
            </h2>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <form noValidate onSubmit={(e) => void handleSubmit(e)} className="space-y-3 p-4 text-xs">
            {error && (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
                {error}
              </div>
            )}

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
                placeholder="e.g. Local Agno A2A"
                className={inputClass("name")}
              />
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-muted-foreground">
                  Protocol
                  <RequiredStar />
                </span>
                <select
                  value={kind}
                  onChange={(e) => {
                    setKind(e.target.value as ExternalExecutorKind);
                    setMissingFields(new Set());
                    setError(null);
                  }}
                  className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none"
                >
                  <option value="a2a">A2A (v1.0+)</option>
                  <option value="agui">AG-UI (SSE)</option>
                  <option value="rest">REST Platform</option>
                  <option value="cli">CLI (Local)</option>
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
              ) : kind === "cli" ? (
                <label className="space-y-1">
                  <span className="text-muted-foreground">CLI Preset</span>
                  <select
                    value={cliPreset}
                    onChange={(e) => {
                      const next = e.target.value as CliPreset;
                      setCliPreset(next);
                      if (
                        !command.trim() ||
                        Object.values(CLI_DEFAULT_COMMANDS).includes(command.trim())
                      ) {
                        setCommand(CLI_DEFAULT_COMMANDS[next]);
                      }
                      clearMissing("command");
                    }}
                    className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none"
                  >
                    <option value="generic">Generic CLI</option>
                    <option value="antigravity">Antigravity CLI</option>
                    <option value="claude">Claude Code</option>
                    <option value="codex">Codex CLI</option>
                    <option value="kimi">Kimi CLI</option>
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

            {kind === "cli" ? (
              <>
                <label className="block space-y-1">
                  <span className="text-muted-foreground">
                    Command
                    <RequiredStar />
                  </span>
                  <input
                    ref={commandRef}
                    value={command}
                    onChange={(e) => {
                      setCommand(e.target.value);
                      clearMissing("command");
                    }}
                    placeholder={
                      cliPreset === "generic"
                        ? "e.g. python or claude"
                        : CLI_DEFAULT_COMMANDS[cliPreset]
                    }
                    className={inputClass("command", "font-mono")}
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-muted-foreground">
                    {cliPreset === "generic"
                      ? "Arguments (supports {{goal}}, {{sessionId}}, {{workingDir}})"
                      : "Custom Arguments (leave blank for preset defaults)"}
                  </span>
                  <input
                    value={argsText}
                    onChange={(e) => setArgsText(e.target.value)}
                    placeholder={
                      cliPreset === "generic" ? 'agent.py --prompt "{{goal}}"' : "Preset defaults"
                    }
                    className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none focus:border-indigo-400"
                  />
                </label>

                <div className="grid grid-cols-3 gap-3">
                  <label className="col-span-2 block space-y-1">
                    <span className="text-muted-foreground">Default Working Directory</span>
                    <input
                      value={workingDir}
                      onChange={(e) => setWorkingDir(e.target.value)}
                      placeholder="e.g. D:\projects\my-app"
                      className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none focus:border-indigo-400"
                    />
                  </label>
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
                </div>
              </>
            ) : (
              <>
                <label className="block space-y-1">
                  <span className="text-muted-foreground">
                    {kind === "a2a"
                      ? "Discovery Endpoint (must include {agentId})"
                      : kind === "agui"
                        ? "Agent Endpoint (must include {agentId})"
                        : "Base / Endpoint URL"}
                    <RequiredStar />
                  </span>
                  <input
                    ref={urlRef}
                    value={urlTemplate}
                    onChange={(e) => {
                      setUrlTemplate(e.target.value);
                      clearMissing("url");
                    }}
                    placeholder={urlPlaceholder}
                    className={inputClass("url", "font-mono")}
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-muted-foreground">
                    {needsAgentIds ? (
                      <>
                        Agent IDs (comma-separated)
                        <RequiredStar />
                      </>
                    ) : (
                      "Agent IDs (leave blank to auto-discover for Agno/Mastra)"
                    )}
                  </span>
                  <input
                    ref={agentIdsRef}
                    value={agentIdsText}
                    onChange={(e) => {
                      setAgentIdsText(e.target.value);
                      clearMissing("agentIds");
                    }}
                    placeholder="test_agent, code_agent"
                    className={inputClass("agentIds", "font-mono")}
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-muted-foreground">Agent Credential</span>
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
              </>
            )}

            <label className="block space-y-1">
              <span className="text-muted-foreground">Description</span>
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
            </div>

            <div className="flex items-center justify-between border-t border-border pt-3">
              <div>
                {isEdit && (
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => setDeleteOpen(true)}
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
                  {saving ? "Saving…" : "Save"}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>

      <DeleteConfirmDialog
        open={deleteOpen}
        title="Delete external endpoint"
        description={
          <>
            Permanently delete <strong>{initial?.name ?? initial?.id}</strong>? This cannot be
            undone.
          </>
        }
        deleting={deleting}
        onCancel={() => setDeleteOpen(false)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </>
  );
}
