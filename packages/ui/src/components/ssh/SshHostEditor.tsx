// Two-column SSH Host Editor with fingerprint verification, SFTP toggle, and shared shell guardrails.
import { useCallback, useMemo, useRef, useState, type FormEvent } from "react";
import {
  BUILTIN_READONLY_CATEGORIES,
  DEFAULT_SSH_COMMAND_DENY,
  compileCommandRule,
  type PublicCredentialRecord,
  type SshHostConfig,
  type SshVerifyResultDto,
} from "@nango/shared";
import { CheckCircle2, Plug, ShieldCheck, Terminal, XCircle } from "lucide-react";
import { useCredentials } from "../../hooks/useCredentials";
import { api } from "../../lib/api";
import { fieldInputClass, generateUniqueId, useRequiredFields } from "../../lib/form";
import { useWorkbenchStore } from "../../store/workbench";
import { BadgeListInput } from "../shared/BadgeListInput";
import { CredentialSelect } from "../shared/CredentialSelect";
import { ResourceEditorShell } from "../shared/ResourceEditorShell";
import { RequiredStar } from "../shared/RequiredStar";

interface SshHostEditorProps {
  hostId?: string;
  host?: SshHostConfig;
}

function validateSshCommandRule(candidate: string): string | null {
  try {
    compileCommandRule(candidate);
    return null;
  } catch (err) {
    return `Invalid rule '${candidate}': ${err instanceof Error ? err.message : String(err)}`;
  }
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

  const filterSshCreds = useCallback(
    (c: PublicCredentialRecord) => c.authType === "basic_auth" || c.authType === "private_key",
    [],
  );
  const { credentials } = useCredentials(filterSshCreds);
  const { missingFields, setMissingFields, clearMissing } = useRequiredFields();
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

  const matchedCred = useMemo(
    () => credentials.find((c) => c.name === credentialRef || c.id === credentialRef),
    [credentials, credentialRef],
  );

  function inputClass(field: string, extra = ""): string {
    return `${fieldInputClass(
      "w-full rounded-md border bg-background px-2.5 text-xs outline-none transition",
      missingFields.has(field),
    )} ${extra}`;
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
    const targetId = isNew ? generateUniqueId(cleanName, "ssh", existingIds) : hostId!;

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
    <ResourceEditorShell
      formId="ssh-host-form"
      icon={<Terminal className="h-4 w-4 shrink-0 text-emerald-400" />}
      title={isNew ? "New SSH Host" : host.name}
      subtitleId={!isNew ? host.id : undefined}
      saving={saving}
      error={error}
      onBack={() => selectItem(null)}
      onSubmit={(e) => void handleSubmit(e)}
      actions={
        <button
          type="button"
          disabled={verifying}
          onClick={() => void handleVerify()}
          className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 hover:bg-accent disabled:opacity-40"
        >
          <Plug className="h-3 w-3" />
          <span>{verifying ? "Testing…" : "Test Connection"}</span>
        </button>
      }
      deleteButtonTitle="Delete SSH host"
      deleteDialog={
        !isNew
          ? {
              open: deleteOpen,
              title: "Delete SSH host",
              description: (
                <>
                  Delete SSH host <strong>{host?.name ?? hostId}</strong> ({host?.host}:{host?.port}
                  )? This cannot be undone.
                </>
              ),
              deleting,
              onOpen: () => setDeleteOpen(true),
              onCancel: () => setDeleteOpen(false),
              onConfirm: () => void handleConfirmDelete(),
            }
          : undefined
      }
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
          <CredentialSelect
            ref={credRef}
            credentials={credentials}
            value={matchedCred?.name ?? credentialRef}
            onChange={(val) => {
              setCredentialRef(val);
              clearMissing("credentialRef");
            }}
            className={inputClass("credentialRef", "h-8")}
            emptyLabel="No SSH credentials — add a Basic Auth or Private Key credential first"
            formatOption={(c) =>
              `${c.name} (${c.authType === "private_key" ? "Private Key" : "Password"})`
            }
          />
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
        <BadgeListInput
          validate={validateSshCommandRule}
          label="Denied Commands (always takes precedence)"
          placeholder="e.g. shutdown, reboot, rm -rf / (press Enter)"
          emptyHint="No custom denied commands configured."
          items={commandDeny}
          variant="deny"
          onChange={setCommandDeny}
          onResetDefaults={() => setCommandDeny([...DEFAULT_SSH_COMMAND_DENY])}
        />

        <div className="pt-4">
          <BadgeListInput
            validate={validateSshCommandRule}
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
    </ResourceEditorShell>
  );
}
