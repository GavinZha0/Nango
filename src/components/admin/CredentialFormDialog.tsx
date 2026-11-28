"use client";

import { useMemo, useState, type ReactNode, type FormEvent } from "react";
import { Check, Copy, Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import type { CredentialType } from "@/lib/db/schema";
import {
  PROVIDERS,
  PROVIDER_MAP,
  SERVICE_LABELS,
  type ProviderEntry,
} from "@/lib/constants/providers";
import type { CredentialServiceType } from "@/lib/db/schema";
import { readApiError } from "@/lib/http/error-envelope";

// Types

export interface CredentialRow {
  id: string;
  name: string;
  type: string;
  serviceType: string;
  provider: string | null;
  restUrl: string | null;
  aguiUrl: string | null;
  metadata: {
    keyPreview?: string;
    expiresAt?: string;
    headerName?: string;
    username?: string;
    clientId?: string;
    tokenUrl?: string;
    publicKey?: string;
    agentIds?: string[];
  } | null;
  enabled: boolean;
  createdAt: string | Date;
  updatedAt: string | Date;
  /** Number of resources referencing this credential. */
  usageCount: number;
}

interface CredentialFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
  /** When provided, the dialog is in edit mode. */
  editing?: CredentialRow;
  /** Decrypted payload for `editing` when the admin reveal window is unlocked. */
  decryptedPayload?: Record<string, unknown>;
  /** Service type passed from the active filter in management page. */
  serviceType?: CredentialServiceType;
}

// Payload field definitions per type

interface PayloadField {
  key: string;
  label: string;
  placeholder?: string;
  /** "textarea" renders a multi-line input (PEM keys, certs, …). */
  type?: "text" | "password" | "url" | "textarea";
}

const PAYLOAD_FIELDS: Record<CredentialType, PayloadField[]> = {
  bearer_token: [
    { key: "token", label: "Bearer Token", placeholder: "eyJ…", type: "password" },
  ],
  api_key: [
    { key: "key", label: "API Key", placeholder: "sk-…", type: "password" },
    {
      key: "headerName",
      label: "Header Name",
      placeholder: "X-API-Key (default) or Authorization",
      type: "text",
    },
  ],
  basic_auth: [
    { key: "username", label: "Username" },
    { key: "password", label: "Password", type: "password" },
  ],
  oauth_client: [
    { key: "clientId", label: "Client ID" },
    { key: "clientSecret", label: "Client Secret", type: "password" },
    { key: "tokenUrl", label: "Token URL", placeholder: "https://…/oauth/token", type: "url" },
  ],
  // Two-key authentication. publicKey is mirrored to metadata for edit-form display.
  keypair: [
    { key: "publicKey", label: "Public Key", placeholder: "pk-…", type: "text" },
    { key: "secretKey", label: "Secret Key", placeholder: "sk-…", type: "password" },
  ],
  // SSH key auth. Username travels alongside the secret. Passphrase is optional.
  private_key: [
    { key: "username", label: "Username" },
    {
      key: "privateKey",
      label: "Private Key (OpenSSH PEM)",
      placeholder: "-----BEGIN OPENSSH PRIVATE KEY-----\n…",
      type: "textarea",
    },
    { key: "passphrase", label: "Passphrase", type: "password", placeholder: "Optional" },
  ],
};

const CREDENTIAL_TYPES: { value: CredentialType; label: string }[] = [
  { value: "bearer_token", label: "Bearer Token" },
  { value: "api_key", label: "API Key" },
  { value: "basic_auth", label: "Basic Auth (username + password)" },
  { value: "oauth_client", label: "OAuth Client" },
  { value: "keypair", label: "Key Pair (public + secret)" },
  { value: "private_key", label: "Private Key (SSH)" },
];

// Component

const DEFAULT_API_KEY_HEADER = "X-API-Key";

const PUBLIC_FIELD_KEYS: ReadonlySet<string> = new Set([
  "headerName",
  "username",
  "clientId",
  "tokenUrl",
  "publicKey",
]);

function readStringField(
  source: Record<string, unknown> | null | undefined,
  key: string,
): string {
  const val = source?.[key];
  return typeof val === "string" ? val : "";
}

function getInitialPayloadForType(
  type: CredentialType,
  editing?: CredentialRow,
  decryptedPayload?: Record<string, unknown>,
): Record<string, string> {
  const fields = PAYLOAD_FIELDS[type] ?? [];
  const meta = editing?.metadata as Record<string, unknown> | null | undefined;
  const out: Record<string, string> = {};

  for (const f of fields) {
    if (f.key === "headerName") {
      out.headerName =
        readStringField(decryptedPayload, "headerName") ||
        readStringField(meta, "headerName") ||
        DEFAULT_API_KEY_HEADER;
      continue;
    }
    if (PUBLIC_FIELD_KEYS.has(f.key)) {
      const val = readStringField(decryptedPayload, f.key) || readStringField(meta, f.key);
      if (val) out[f.key] = val;
      continue;
    }
    if (decryptedPayload) {
      const secretVal = readStringField(decryptedPayload, f.key);
      if (secretVal) out[f.key] = secretVal;
    }
  }
  return out;
}

interface FormState {
  name: string;
  type: CredentialType;
  provider: string;
  restUrl: string;
  aguiUrl: string;
  agentIdsText: string;
  payload: Record<string, string>;
  error: string;
}

function parseAgentIds(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

function initialFormState(
  editing?: CredentialRow,
  decryptedPayload?: Record<string, unknown>,
): FormState {
  const type = (editing?.type as CredentialType) ?? "bearer_token";
  return {
    name: editing?.name ?? "",
    type,
    provider: editing?.provider ?? "",
    restUrl: editing?.restUrl ?? "",
    aguiUrl: editing?.aguiUrl ?? "",
    agentIdsText: editing?.metadata?.agentIds?.join(", ") ?? "",
    payload: getInitialPayloadForType(type, editing, decryptedPayload),
    error: "",
  };
}

export function CredentialFormDialog({
  open,
  onOpenChange,
  onSuccess,
  editing,
  decryptedPayload,
  serviceType,
}: CredentialFormDialogProps): ReactNode {
  const isEdit = Boolean(editing);
  const isUnlocked = Boolean(decryptedPayload);
  const currentServiceType: CredentialServiceType =
    (editing?.serviceType as CredentialServiceType) || serviceType || "llm";

  const [form, setForm] = useState<FormState>(() => initialFormState(editing, decryptedPayload));
  const [showAguiUrl, setShowAguiUrl] = useState(() => Boolean(editing?.aguiUrl));
  const [revealedFields, setRevealedFields] = useState<Record<string, boolean>>({});
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const baselinePayload = useMemo(
    () => (editing ? getInitialPayloadForType(editing.type as CredentialType, editing, decryptedPayload) : {}),
    [editing, decryptedPayload],
  );

  // Reset form whenever the dialog opens, target changes, or unlock state flips
  const [prevInputs, setPrevInputs] = useState({ open, editingId: editing?.id, isUnlocked });
  if (
    prevInputs.open !== open ||
    prevInputs.editingId !== editing?.id ||
    prevInputs.isUnlocked !== isUnlocked
  ) {
    setPrevInputs({ open, editingId: editing?.id, isUnlocked });
    setForm(initialFormState(editing, decryptedPayload));
    setShowAguiUrl(Boolean(editing?.aguiUrl));
    setRevealedFields({});
    setCopiedField(null);
  }

  function setField<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function setPayloadField(key: string, value: string) {
    setForm((f) => ({ ...f, payload: { ...f.payload, [key]: value } }));
  }

  async function handleCopyField(key: string, value: string) {
    if (!value || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(key);
      setTimeout(() => {
        setCopiedField((prev) => (prev === key ? null : prev));
      }, 1500);
    } catch {
      // Clipboard API may reject in insecure HTTP contexts or without permission.
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setField("error", "");

    if (!form.provider) {
      setField("error", "Please select a provider.");
      return;
    }

    // For api_key, ensure headerName defaults to X-API-Key if empty or cleared
    const currentPayload = { ...form.payload };
    if (form.type === "api_key") {
      const trimmedHeader = currentPayload.headerName?.trim();
      currentPayload.headerName = trimmedHeader || DEFAULT_API_KEY_HEADER;
    }

    const fields = PAYLOAD_FIELDS[form.type];
    const changedPayload: Record<string, string> = {};

    if (isEdit) {
      for (const f of fields) {
        const nextVal = currentPayload[f.key]?.trim() ?? "";
        const prevVal = baselinePayload[f.key]?.trim() ?? "";
        const isPrefilled = PUBLIC_FIELD_KEYS.has(f.key) || isUnlocked;
        if (isPrefilled) {
          if (nextVal !== prevVal && (nextVal !== "" || f.key === "passphrase")) {
            changedPayload[f.key] = nextVal;
          }
        } else if (nextVal !== "") {
          changedPayload[f.key] = nextVal;
        }
      }
    } else {
      for (const f of fields) {
        const val = currentPayload[f.key]?.trim() ?? "";
        if (f.key === "headerName" || val !== "") {
          changedPayload[f.key] = val;
        }
      }
    }

    const hasSecretOnCreate = fields
      .filter((f) => !PUBLIC_FIELD_KEYS.has(f.key))
      .some((f) => Boolean(changedPayload[f.key]));

    if (!isEdit && !hasSecretOnCreate) {
      setField(
        "error",
        form.type === "api_key"
          ? "Please fill in the API Key."
          : "Please fill in the credential fields.",
      );
      return;
    }

    const supportsAguiFastPath =
      currentServiceType === "agent" &&
      (form.provider === "agno" || form.provider === "dify");

    setSubmitting(true);
    try {
      const body: Record<string, unknown> = {
        name: form.name,
        serviceType: currentServiceType,
        provider: form.provider,
        restUrl: form.restUrl.trim() || null,
        // Only persist AG-UI URL for platforms supporting the AG-UI fast-path.
        aguiUrl: supportsAguiFastPath ? form.aguiUrl.trim() || null : null,
      };
      if (form.provider === "a2a") {
        body.agentIds = parseAgentIds(form.agentIdsText);
      }
      if (!isEdit) body.type = form.type;
      if (Object.keys(changedPayload).length > 0) {
        body.payload = changedPayload;
      }

      const url = isEdit
        ? `/api/admin/credentials/${editing!.id}`
        : "/api/admin/credentials";
      const method = isEdit ? "PATCH" : "POST";

      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        // Standard envelope expands `details.issues`.
        setField("error", await readApiError(res));
        return;
      }

      onOpenChange(false);
      onSuccess();
    } catch {
      setField("error", "Unexpected error — please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  const fields = PAYLOAD_FIELDS[form.type];
  // SSH servers hide URL inputs.
  const isSsh = form.provider === "ssh";
  const isA2a = form.provider === "a2a";
  // SearXNG is keyless, but the shared form requires a non-empty
  // secret — the provider treats the value as an anonymous placeholder
  // and sends no auth header.
  const isSearxng = form.provider === "searxng";
  // AG-UI fast-path URL is only meaningful for agno / dify agent platforms.
  const supportsAguiFastPath =
    currentServiceType === "agent" &&
    (form.provider === "agno" || form.provider === "dify");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit Credential" : "New Credential"}</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3 py-2">
          {/* Name */}
          <div className="grid grid-cols-[80px_1fr] items-center gap-2">
            <Label htmlFor="cred-name">Name <span className="text-destructive">*</span></Label>
            <Input
              id="cred-name"
              value={form.name}
              onChange={(e) => setField("name", e.target.value)}
              required
              placeholder="e.g. OpenAI Production"
            />
          </div>

          {/* Provider — 2-col searchable grid, auto-fills serviceType */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label>Provider <span className="text-destructive">*</span></Label>
              {form.provider && (
                <span className="text-xs text-muted-foreground">
                  {PROVIDERS.find((p) => p.value === form.provider && p.service === currentServiceType)?.label ?? form.provider}
                  <span className="mx-1">·</span>
                  {SERVICE_LABELS[currentServiceType]}
                </span>
              )}
            </div>
            <ProviderPicker
              value={form.provider}
              serviceType={currentServiceType}
              onChange={(v) => setField("provider", v)}
            />
          </div>

          {/* Endpoint URLs — hidden for SSH (host/port live on ssh_server).
              Every other provider starts with a single primary URL row;
              A2A adds optional multi-agent IDs for `{agentId}` templates,
              and Agno/Dify expose an optional AG-UI fast-path toggle. */}
          {!isSsh && (
            <div className="space-y-3 rounded-md border p-3">
              <div className="flex items-center gap-3">
                <Label htmlFor="cred-rest-url" className="w-32 shrink-0">
                  {isA2a ? "A2A Endpoint URL" : "Base URL"}
                </Label>
                <Input
                  id="cred-rest-url"
                  type="text"
                  value={form.restUrl}
                  onChange={(e) => setField("restUrl", e.target.value)}
                  placeholder={
                    isA2a
                      ? "http://localhost:7878/agents/{agentId}/a2a"
                      : isSearxng
                        ? "http://127.0.0.1:8680 (pnpm dev) / http://searxng:8080 (nango-app in Docker)"
                        : (PROVIDER_MAP.get(form.provider)?.defaultRestUrl ??
                            "http://localhost:7878")
                  }
                  className="flex-1"
                />
              </div>
              {isA2a && (
                <div className="flex items-center gap-3">
                  <Label htmlFor="cred-agent-ids" className="w-32 shrink-0">
                    Agent IDs
                  </Label>
                  <Input
                    id="cred-agent-ids"
                    type="text"
                    value={form.agentIdsText}
                    onChange={(e) => setField("agentIdsText", e.target.value)}
                    placeholder="comma-separated IDs"
                    className="flex-1"
                  />
                </div>
              )}
              {supportsAguiFastPath && (
                showAguiUrl || Boolean(form.aguiUrl.trim()) ? (
                  <div className="flex items-center gap-3">
                    <Label htmlFor="cred-agui-url" className="w-32 shrink-0">
                      AG-UI URL
                    </Label>
                    <Input
                      id="cred-agui-url"
                      type="url"
                      value={form.aguiUrl}
                      onChange={(e) => setField("aguiUrl", e.target.value)}
                      placeholder="Optional: http://localhost:7878/agui/{agentId}/agui"
                      className="flex-1"
                    />
                  </div>
                ) : (
                  <div className="pl-[140px]">
                    <button
                      type="button"
                      onClick={() => setShowAguiUrl(true)}
                      className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    >
                      + Add optional AG-UI fast-path URL
                    </button>
                  </div>
                )
              )}
            </div>
          )}

          <div className="flex items-center gap-3">
            <Label htmlFor="cred-type" className="w-[140px] shrink-0">Credential Type</Label>
            {!isEdit ? (
              // Select's root isn't a flex child; the wrapper keeps it
              // from collapsing to content width.
              <div className="flex-1">
                <Select
                  value={form.type}
                  items={CREDENTIAL_TYPES.map((ct) => ({ value: ct.value, label: ct.label }))}
                  onValueChange={(v) => {
                    const nextType = v as CredentialType;
                    setForm((f) => ({
                      ...f,
                      type: nextType,
                      payload: getInitialPayloadForType(nextType, editing),
                    }));
                  }}
                >
                  <SelectTrigger id="cred-type" aria-label="Credential Type" data-testid="cred-type-select" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CREDENTIAL_TYPES.map((ct) => (
                      <SelectItem key={ct.value} value={ct.value}>
                        {ct.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : (
              <Input
                id="cred-type"
                value={CREDENTIAL_TYPES.find((ct) => ct.value === form.type)?.label ?? form.type}
                disabled
                className="flex-1"
              />
            )}
          </div>

          {/* Secret Fields — driven by PAYLOAD_FIELDS[form.type]. */}
          <div className="space-y-3 rounded-md border p-3">
            {isSsh && (
              <p className="text-xs text-muted-foreground">
                The host, port, and pinned fingerprint live on the SSH server row —
                create one from the SSH Hosts panel after saving the credential.
              </p>
            )}
            {isSearxng && (
              <p className="text-xs text-muted-foreground">
                SearXNG has no request authentication. Enter{" "}
                <code>none</code>, <code>empty</code>, or <code>anonymous</code>{" "}
                in the secret field — the runtime treats these as anonymous
                placeholders and sends no Authorization header. Base URL:
                use <code>http://127.0.0.1:8680</code> when Nango runs via{" "}
                <code>pnpm dev</code> on the host; use{" "}
                <code>http://searxng:8080</code> only when the Nango app runs
                in the same Docker compose stack.
              </p>
            )}
            {fields.map((f) => {
              const isSecret = f.type === "password" || f.type === "textarea";
              const fieldVal = form.payload[f.key] ?? "";
              const placeholder = isEdit && isSecret && !isUnlocked
                ? "••••••••  (saved, leave blank to keep)"
                : f.placeholder;
              const canRevealOrCopy = isEdit && isUnlocked && isSecret;

              if (f.type === "textarea") {
                return (
                  <div key={f.key} className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label htmlFor={`cred-${f.key}`}>{f.label}</Label>
                      {canRevealOrCopy && fieldVal && (
                        <button
                          type="button"
                          onClick={() => void handleCopyField(f.key, fieldVal)}
                          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground cursor-pointer"
                          aria-label={`Copy ${f.label}`}
                        >
                          {copiedField === f.key ? (
                            <Check className="h-3.5 w-3.5 text-emerald-500" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                          {copiedField === f.key ? "Copied" : "Copy"}
                        </button>
                      )}
                    </div>
                    <textarea
                      id={`cred-${f.key}`}
                      className={cn(
                        "w-full min-h-[120px] rounded-md border bg-background px-3 py-2 text-sm font-mono",
                        isEdit && isSecret && !isUnlocked && "placeholder:text-yellow-400",
                      )}
                      value={fieldVal}
                      onChange={(e) => setPayloadField(f.key, e.target.value)}
                      placeholder={placeholder}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </div>
                );
              }

              const inputType =
                f.type === "password" && revealedFields[f.key] ? "text" : (f.type ?? "text");

              return (
                <div key={f.key} className="flex items-center gap-3">
                  <Label
                    htmlFor={`cred-${f.key}`}
                    className="w-32 shrink-0"
                  >
                    {f.label}
                  </Label>
                  <div className="relative flex-1">
                    <Input
                      id={`cred-${f.key}`}
                      type={inputType}
                      value={fieldVal}
                      onChange={(e) => setPayloadField(f.key, e.target.value)}
                      onBlur={(e) => {
                        if (f.key === "headerName" && !e.target.value.trim()) {
                          setPayloadField(f.key, DEFAULT_API_KEY_HEADER);
                        }
                      }}
                      placeholder={placeholder}
                      autoComplete="off"
                      className={cn(
                        canRevealOrCopy && "pr-16",
                        isEdit && isSecret && !isUnlocked && "placeholder:text-yellow-400",
                      )}
                    />
                    {canRevealOrCopy && (
                      <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() =>
                            setRevealedFields((prev) => ({ ...prev, [f.key]: !prev[f.key] }))
                          }
                          className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:text-foreground cursor-pointer"
                          aria-label={revealedFields[f.key] ? `Hide ${f.label}` : `Show ${f.label}`}
                        >
                          {revealedFields[f.key] ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                        {fieldVal && (
                          <button
                            type="button"
                            onClick={() => void handleCopyField(f.key, fieldVal)}
                            className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:text-foreground cursor-pointer"
                            aria-label={`Copy ${f.label}`}
                          >
                            {copiedField === f.key ? (
                              <Check className="h-3.5 w-3.5 text-emerald-500" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {form.error && (
            <p className="whitespace-pre-line text-sm text-destructive">{form.error}</p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              data-testid="credential-cancel-btn"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={submitting}
              data-testid="credential-submit-btn"
            >
              {submitting ? (isEdit ? "Saving…" : "Creating…") : (isEdit ? "Save Changes" : "Create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ProviderPicker

interface ProviderPickerProps {
  value: string;
  onChange: (value: string) => void;
  serviceType: CredentialServiceType;
}

/** Deterministic Tailwind color class set for the letter avatar. */
const AVATAR_PALETTE: string[] = [
  "bg-rose-500/15 text-rose-600 dark:text-rose-400",
  "bg-orange-500/15 text-orange-600 dark:text-orange-400",
  "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  "bg-lime-500/15 text-lime-600 dark:text-lime-400",
  "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  "bg-teal-500/15 text-teal-600 dark:text-teal-400",
  "bg-sky-500/15 text-sky-600 dark:text-sky-400",
  "bg-blue-500/15 text-blue-600 dark:text-blue-400",
  "bg-indigo-500/15 text-indigo-600 dark:text-indigo-400",
  "bg-violet-500/15 text-violet-600 dark:text-violet-400",
  "bg-fuchsia-500/15 text-fuchsia-600 dark:text-fuchsia-400",
  "bg-pink-500/15 text-pink-600 dark:text-pink-400",
];

/** djb2-style hash → palette index. Stable across renders. */
function avatarColorClass(slug: string): string {
  let h: number = 5381;
  for (let i = 0; i < slug.length; i++) {
    h = ((h << 5) + h + slug.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[h % AVATAR_PALETTE.length];
}

/** Initials shown in the letter avatar (max 2 chars). */
function providerInitials(p: ProviderEntry): string {
  const words: string[] = p.label.replace(/[()]/g, "").split(/\s+/).filter(Boolean);
  const head: string = words[0] ?? p.value;
  if (words.length >= 2) return (head[0] + words[1][0]).toUpperCase();
  return head.slice(0, 2).toUpperCase();
}

function ProviderPicker({ value, onChange, serviceType }: ProviderPickerProps): ReactNode {
  const items: ProviderEntry[] = useMemo(() => {
    return PROVIDERS.filter((p) => p.service === serviceType);
  }, [serviceType]);

  return (
    <div className="rounded-md border p-2">
      {items.length === 0 ? (
        <p className="px-2 py-6 text-center text-xs text-muted-foreground">
          No providers in this category.
        </p>
      ) : (
        <div className="grid grid-cols-3 gap-1.5 max-h-56 overflow-y-auto">
          {items.map((p) => {
            const selected: boolean = value === p.value;
            return (
              <button
                key={p.value}
                type="button"
                onClick={() => onChange(p.value)}
                aria-pressed={selected}
                className={cn(
                  "flex items-center gap-2 rounded-md border px-2 py-1.5 text-left text-sm transition cursor-pointer",
                  "hover:bg-accent hover:text-accent-foreground",
                  selected
                    ? "border-primary bg-accent ring-1 ring-primary"
                    : "border-border",
                )}
              >
                <span
                  className={cn(
                    "flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold",
                    avatarColorClass(p.value),
                  )}
                  aria-hidden
                >
                  {providerInitials(p)}
                </span>
                <span className="truncate">{p.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

