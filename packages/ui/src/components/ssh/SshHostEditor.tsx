// Two-column SSH Host Editor with fingerprint verification, SFTP toggle, and shared shell guardrails.
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  BUILTIN_READONLY_CATEGORIES,
  DEFAULT_SSH_COMMAND_DENY,
  alphabeticCompare,
  compileCommandRule,
  type PublicCredentialRecord,
  type SshHostConfig,
} from "@nango/shared";
import {
  ArrowLeft,
  CheckCircle2,
  Plug,
  Plus,
  RotateCcw,
  Save,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { api, type SshVerifyResultDto } from "../../lib/api";
import { useWorkbenchStore } from "../../store/workbench";
import { DeleteConfirmDialog } from "../DeleteConfirmDialog";

interface SshHostEditorProps {
  hostId?: string;
  host?: SshHostConfig;
}

function generateUniqueHostId(name: string, existingIds: ReadonlySet<string>): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const base =
    slug && /^[a-z0-9]/.test(slug) ? slug : `ssh-${Math.random().toString(36).slice(2, 8)}`;
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `ssh-${Date.now().toString(36)}`;
}

function RequiredStar() {
  return <span className="ml-0.5 text-destructive">*</span>;
}

function CommandBadgeInput({
  label,
  placeholder,
  emptyHint,
  items,
  variant,
  onChange,
  onResetDefaults,
}: {
  label: string;
  placeholder: string;
  emptyHint: string;
  items: string[];
  variant: "allow" | "deny";
  onChange: (next: string[]) => void;
  onResetDefaults?: () => void;
}) {
  const [draft, setDraft] = useState("");
  const [ruleError, setRuleError] = useState<string | null>(null);

  function addRules(raw: string) {
    const candidates = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (candidates.length === 0) return;

    for (const c of candidates) {
      try {
        compileCommandRule(c);
      } catch (err) {
        setRuleError(`Invalid rule '${c}': ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }

    const existing = new Set(items);
    const merged = [...items];
    for (const c of candidates) {
      if (!existing.has(c)) {
        existing.add(c);
        merged.push(c);
      }
    }
    setRuleError(null);
    setDraft("");
    onChange(merged);
  }

  const badgeClass =
    variant === "deny"
      ? "border-destructive/35 bg-destructive/10 text-foreground"
      : "border-emerald-500/35 bg-emerald-500/10 text-foreground";

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-muted-foreground">{label}</span>
        {onResetDefaults && (
          <button
            type="button"
            onClick={onResetDefaults}
            className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
          >
            <RotateCcw className="h-3 w-3" />
            <span>Reset defaults</span>
          </button>
        )}
      </div>

      <div className="flex items-center gap-1.5">
        <input
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            if (ruleError) setRuleError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addRules(draft);
            }
          }}
          onPaste={(e) => {
            const pasted = e.clipboardData.getData("text");
            if (pasted.includes("\n")) {
              e.preventDefault();
              addRules(pasted);
            }
          }}
          placeholder={placeholder}
          className={`h-8 min-w-0 flex-1 rounded-md border bg-background px-2.5 font-mono text-xs outline-none transition ${
            ruleError
              ? "border-destructive ring-1 ring-destructive/40"
              : "border-input focus:border-indigo-400"
          }`}
        />
        <button
          type="button"
          onClick={() => addRules(draft)}
          disabled={!draft.trim()}
          className="flex h-8 shrink-0 items-center gap-1 rounded-md border border-border px-2.5 text-xs hover:bg-accent disabled:opacity-40"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>Add</span>
        </button>
      </div>

      {ruleError && <p className="text-[11px] text-destructive">{ruleError}</p>}

      {items.length === 0 ? (
        <p className="rounded-md border border-dashed border-border/60 px-3 py-2 text-[11px] text-muted-foreground">
          {emptyHint}
        </p>
      ) : (
        <div className="flex flex-wrap gap-1.5 rounded-md border border-border/60 bg-muted/15 p-2.5">
          {items.map((cmd) => (
            <span
              key={cmd}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] ${badgeClass}`}
            >
              <span>{cmd}</span>
              <button
                type="button"
                onClick={() => onChange(items.filter((x) => x !== cmd))}
                title={`Remove ${cmd}`}
                aria-label={`Remove ${cmd}`}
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

export function SshHostEditor({ hostId, host }: SshHostEditorProps) {
  const { workspace, refreshWorkspace, selectItem } = useWorkbenchStore();
  const isNew = !hostId || !host;

  const [name, setName] = useState(host?.name ?? "");
  const [description, setDescription] = useState(host?.description ?? "");
  const [hostname, setHostname] = useState(host?.host ?? "");
  const [port, setPort] = useState(String(host?.port ?? 22));
  const [credentialRef, setCredentialRef] = useState(host?.credentialRef ?? "");
  const [fingerprint, setFingerprint] = useState(host?.knownHostFingerprint ?? "");
  const [enabled, setEnabled] = useState(host?.enabled ?? true);
  const [loginShell, setLoginShell] = useState(host?.loginShell ?? true);
  const [sftpEnabled, setSftpEnabled] = useState(host?.sftpEnabled ?? false);
  const [commandAllow, setCommandAllow] = useState<string[]>(() => [...(host?.commandAllow ?? [])]);
  const [commandDeny, setCommandDeny] = useState<string[]>(() =>
    isNew ? [...DEFAULT_SSH_COMMAND_DENY] : [...(host?.commandDeny ?? [])],
  );

  const [credentials, setCredentials] = useState<PublicCredentialRecord[]>([]);
  const [missingFields, setMissingFields] = useState<Set<string>>(() => new Set());
  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<SshVerifyResultDto | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameRef = useRef<HTMLInputElement>(null);
  const hostRef = useRef<HTMLInputElement>(null);
  const portRef = useRef<HTMLInputElement>(null);
  const credRef = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    let active = true;
    api
      .listCredentials()
      .then((res) => {
        if (!active) return;
        const eligible = res.items
          .filter((c) => c.authType === "basic_auth" || c.authType === "private_key")
          .sort((a, b) => alphabeticCompare(a.name, b.name));
        setCredentials(eligible);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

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

  async function handleVerify() {
    setError(null);
    setVerifyResult(null);
    const cleanHost = hostname.trim();
    const cleanCred = (matchedCred?.name ?? credentialRef).trim();
    const portNum = Number(port);
    const missing = new Set<string>();
    if (!cleanHost) missing.add("host");
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) missing.add("port");
    if (!cleanCred) missing.add("credentialRef");
    if (missing.size > 0) {
      setMissingFields(missing);
      if (missing.has("host")) hostRef.current?.focus();
      else if (missing.has("port")) portRef.current?.focus();
      else if (missing.has("credentialRef")) credRef.current?.focus();
      return;
    }

    setVerifying(true);
    try {
      const res = await api.verifySshHost({
        host: cleanHost,
        port: portNum,
        credentialRef: cleanCred,
        knownHostFingerprint: fingerprint.trim() || null,
      });
      setVerifyResult(res);
      if (res.ok && res.fingerprint && !fingerprint.trim()) {
        setFingerprint(res.fingerprint);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to verify SSH connection");
    } finally {
      setVerifying(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const cleanName = name.trim();
    const cleanHost = hostname.trim();
    const cleanCred = (matchedCred?.name ?? credentialRef).trim();
    const portNum = Number(port);

    const missing = new Set<string>();
    if (!cleanName) missing.add("name");
    if (!cleanHost) missing.add("host");
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) missing.add("port");
    if (!cleanCred) missing.add("credentialRef");
    if (missing.size > 0) {
      setMissingFields(missing);
      if (missing.has("name")) nameRef.current?.focus();
      else if (missing.has("host")) hostRef.current?.focus();
      else if (missing.has("port")) portRef.current?.focus();
      else if (missing.has("credentialRef")) credRef.current?.focus();
      return;
    }

    const existingIds = new Set((workspace?.sshHosts ?? []).map((h) => h.id));
    const targetId = isNew ? generateUniqueHostId(cleanName, existingIds) : hostId!;

    setSaving(true);
    try {
      const res = await api.saveSshHost(targetId, {
        name: cleanName,
        description: description.trim() || undefined,
        enabled,
        host: cleanHost,
        port: portNum,
        credentialRef: cleanCred,
        knownHostFingerprint: fingerprint.trim() || null,
        loginShell,
        sftpEnabled,
        commandAllow,
        commandDeny,
      });
      if (res.item.knownHostFingerprint) {
        setFingerprint(res.item.knownHostFingerprint);
      }
      await refreshWorkspace();
      if (isNew) selectItem(res.item.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save SSH host");
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmDelete() {
    if (!hostId) return;
    setDeleting(true);
    try {
      await api.deleteSshHost(hostId);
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
          <Terminal className="h-4 w-4 shrink-0 text-emerald-400" />
          <h1 className="truncate text-sm font-semibold">
            {isNew ? "New SSH Host" : host.name}
            {!isNew && (
              <span className="ml-1.5 font-mono text-[11px] font-normal text-muted-foreground">
                ({host.id})
              </span>
            )}
          </h1>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 text-xs">
          <button
            type="button"
            disabled={verifying}
            onClick={() => void handleVerify()}
            className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 hover:bg-accent disabled:opacity-40"
          >
            <Plug className="h-3 w-3" />
            <span>{verifying ? "Testing…" : "Test Connection"}</span>
          </button>
          <button
            type="submit"
            form="ssh-host-form"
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
              title="Delete SSH host"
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
        id="ssh-host-form"
        noValidate
        onSubmit={(e) => void handleSubmit(e)}
        className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-[2fr_3fr] lg:overflow-hidden"
      >
        {/* LEFT COLUMN — Connection & Auth */}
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
              placeholder="e.g. Prod App 01"
              className={inputClass("name", "h-8")}
            />
          </label>

          <label className="block space-y-1">
            <span className="text-muted-foreground">Description</span>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Role & environment notes injected into agent prompt"
              className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus:border-indigo-400"
            />
          </label>

          <div className="grid grid-cols-3 gap-3">
            <label className="col-span-2 block space-y-1">
              <span className="text-muted-foreground">
                Host Address
                <RequiredStar />
              </span>
              <input
                ref={hostRef}
                value={hostname}
                onChange={(e) => {
                  setHostname(e.target.value);
                  clearMissing("host");
                }}
                placeholder="10.0.12.45 or app.internal"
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
                  ? "No SSH credentials — add a Basic Auth or Private Key credential first"
                  : "Select credential…"}
              </option>
              {credentials.map((c) => (
                <option key={c.id} value={c.name}>
                  {c.name} ({c.authType === "private_key" ? "Private Key" : "Password"})
                </option>
              ))}
            </select>
          </label>

          <div className="space-y-1.5">
            <label className="block space-y-1">
              <span className="text-muted-foreground">Known Host Fingerprint</span>
              <input
                value={fingerprint}
                onChange={(e) => setFingerprint(e.target.value)}
                placeholder="SHA256:... (auto-captured via Test Connection or Save)"
                className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none focus:border-indigo-400"
              />
            </label>

            {verifyResult && (
              <div
                className={`flex items-start gap-2 rounded-md border px-2.5 py-2 text-[11px] ${
                  verifyResult.ok
                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400"
                    : "border-destructive/40 bg-destructive/10 text-destructive"
                }`}
              >
                {verifyResult.ok ? (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                ) : (
                  <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                )}
                <div className="min-w-0 flex-1 space-y-0.5">
                  {verifyResult.ok ? (
                    <p>
                      Connected in {verifyResult.latencyMs}ms.
                      {!verifyResult.previousFingerprint &&
                        " First connection — review fingerprint and click Save to pin."}
                    </p>
                  ) : (
                    <p>{verifyResult.error ?? "Connection failed"}</p>
                  )}
                  {verifyResult.fingerprintChanged && verifyResult.fingerprint && (
                    <button
                      type="button"
                      onClick={() => {
                        setFingerprint(verifyResult.fingerprint!);
                        setVerifyResult(null);
                      }}
                      className="underline underline-offset-2 hover:text-foreground"
                    >
                      Accept new fingerprint ({verifyResult.fingerprint})
                    </button>
                  )}
                </div>
              </div>
            )}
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
                checked={loginShell}
                onChange={(e) => setLoginShell(e.target.checked)}
              />
              <div>
                <div>Login shell (`bash -lc`)</div>
              </div>
            </label>
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={sftpEnabled}
                onChange={(e) => setSftpEnabled(e.target.checked)}
              />
              <div>
                <div>SFTP file transfer</div>
              </div>
            </label>
          </div>
        </div>

        {/* RIGHT COLUMN — Command Guardrails */}
        <div className="space-y-5 overflow-y-auto p-5 text-xs">
          <CommandBadgeInput
            label="Denied Commands (always takes precedence)"
            placeholder="e.g. shutdown, reboot, rm -rf / (press Enter)"
            emptyHint="No custom denied commands configured."
            items={commandDeny}
            variant="deny"
            onChange={setCommandDeny}
            onResetDefaults={() => setCommandDeny([...DEFAULT_SSH_COMMAND_DENY])}
          />

          <div className="pt-4">
            <CommandBadgeInput
              label="Allowed Commands (supports * wildcard or /regex/)"
              placeholder="e.g. systemctl restart nginx, docker compose up -d (press Enter)"
              emptyHint="Empty — any non-denied command is permitted (mutating commands require approval under Auto mode)."
              items={commandAllow}
              variant="allow"
              onChange={setCommandAllow}
            />
          </div>

          <div className="rounded-md border border-border/60 bg-muted/20 p-3">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
              <span>Built-in Read-Only Diagnostics (Auto-Allowed)</span>
            </div>
            <p className="mt-1 text-[11px] text-muted-foreground">
              Safe read-only commands are automatically allowed and merged with your allowlist;
              non-read-only commands require human approval under Auto mode.
            </p>
            <div className="mt-2.5 space-y-1.5 border-t border-border/60 pt-2">
              {BUILTIN_READONLY_CATEGORIES.map((cat) => (
                <div key={cat.id} className="text-[11px]">
                  <span className="font-medium text-foreground">{cat.label}: </span>
                  <span className="font-mono text-muted-foreground">{cat.commands.join(", ")}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </form>

      <DeleteConfirmDialog
        open={deleteOpen}
        title="Delete SSH host"
        description={
          <>
            Delete SSH host <strong>{host?.name ?? hostId}</strong> ({host?.host}:{host?.port})?
            This cannot be undone.
          </>
        }
        deleting={deleting}
        onCancel={() => setDeleteOpen(false)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </main>
  );
}
