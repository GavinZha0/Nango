// Grouped Credentials management page (V1 filter-pill + single table + unlock session + LLM presets).
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  extractPrimarySecret,
  type CredentialAuthType,
  type CredentialServiceType,
  type LlmApiProtocol,
  type PublicCredentialRecord,
} from "@nango/shared";
import { Check, Copy, KeyRound, Lock, LockOpen, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { api } from "../lib/api";
import { useWorkbenchStore } from "../store/workbench";
import { DeleteConfirmDialog } from "./DeleteConfirmDialog";
import {
  AGENT_PROVIDER_PRESETS,
  ALLOWED_AUTH_TYPES_BY_SERVICE,
  AUTH_PAYLOAD_FIELDS,
  AUTH_TYPE_LABELS,
  LLM_API_PROTOCOL_LABELS,
  LLM_PROVIDER_PRESETS,
  SERVICE_CATEGORIES,
  defaultAuthTypeForService,
  findAgentPreset,
  findProviderPreset,
  type AgentProviderPreset,
  type LlmProviderPreset,
} from "../lib/provider-catalog";

function ProviderIcon({ provider }: { provider: string }) {
  const preset = findProviderPreset(provider) ?? findAgentPreset(provider);
  const label = preset?.short ?? provider.slice(0, 2).toUpperCase();
  const accent = preset?.accent ?? "bg-muted text-muted-foreground border-border";
  return (
    <span
      className={`inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md border font-mono text-[10px] font-bold ${accent}`}
    >
      {label}
    </span>
  );
}

function formatCountdown(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function CredentialsView() {
  const currentUser = useWorkbenchStore((s) => s.currentUser);
  const isAdmin = currentUser?.role === "admin";
  const [items, setItems] = useState<PublicCredentialRecord[]>([]);
  const [activeService, setActiveService] = useState<CredentialServiceType>(() => {
    if (typeof window === "undefined") return "llm";
    const tab = new URLSearchParams(window.location.search).get("tab");
    const valid = SERVICE_CATEGORIES.find((c) => c.service === tab);
    return valid ? valid.service : "llm";
  });

  function selectServiceTab(service: CredentialServiceType) {
    setActiveService(service);
    if (typeof window !== "undefined") {
      const next = service === "llm" ? "/credentials" : `/credentials?tab=${service}`;
      window.history.replaceState(null, "", next);
    }
  }

  // Unlock session (all secrets decrypted in memory for ttlSec, auto-cleared on expiry)
  const [unlockedSecrets, setUnlockedSecrets] = useState<Record<string, Record<string, string>>>(
    {},
  );
  const [unlockRemainingSec, setUnlockRemainingSec] = useState(0);
  const [showUnlockModal, setShowUnlockModal] = useState(false);
  const [unlockPassword, setUnlockPassword] = useState("");
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Create / Edit modal state (locked to activeService; no category switcher inside modal)
  const [showFormModal, setShowFormModal] = useState(false);
  const [editingItem, setEditingItem] = useState<PublicCredentialRecord | null>(null);
  const [provider, setProvider] = useState("openai");
  const [name, setName] = useState("");
  const [authType, setAuthType] = useState<CredentialAuthType>("api_key");
  const [apiProtocol, setApiProtocol] = useState<LlmApiProtocol>("openai-compatible");
  const [payloadFields, setPayloadFields] = useState<Record<string, string>>({});
  const [baseUrl, setBaseUrl] = useState("");
  const [envName, setEnvName] = useState("");
  const [description, setDescription] = useState("");
  const [probing, setProbing] = useState(false);
  const [probeStatus, setProbeStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [missingFields, setMissingFields] = useState<Set<string>>(() => new Set());
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PublicCredentialRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const providerInputRef = useRef<HTMLInputElement>(null);

  function clearMissing(field: string) {
    if (!missingFields.has(field)) return;
    setMissingFields((prev) => {
      const next = new Set(prev);
      next.delete(field);
      return next;
    });
  }

  function fieldBorder(field: string): string {
    return missingFields.has(field)
      ? "border-destructive ring-1 ring-destructive/40"
      : "border-input";
  }

  const isUnlocked = unlockRemainingSec > 0;

  async function load() {
    const res = await api.listCredentials();
    setItems(res.items);
  }

  useEffect(() => {
    let active = true;
    api.listCredentials().then((res) => {
      if (active) setItems(res.items);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!isUnlocked) return;
    const timer = setInterval(() => {
      setUnlockRemainingSec((prev) => {
        if (prev <= 1) {
          setUnlockedSecrets({});
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [isUnlocked]);

  function lockNow() {
    setUnlockedSecrets({});
    setUnlockRemainingSec(0);
  }

  function applyLlmPreset(preset: LlmProviderPreset) {
    setProvider(preset.id);
    if (!editingItem) {
      setName(preset.label);
    }
    setApiProtocol(preset.apiProtocol);
    setAuthType(preset.requiresKey ? "api_key" : "none");
    setBaseUrl(preset.defaultBaseUrl);
    setFetchedModels([]);
    setProbeStatus(null);
  }

  function applyAgentPreset(preset: AgentProviderPreset) {
    setProvider(preset.id);
    if (!editingItem) {
      setName(preset.label);
    }
    setAuthType(preset.defaultAuthType);
  }

  function openCreateModal() {
    setEditingItem(null);
    setFormError(null);
    setMissingFields(new Set());
    setProbeStatus(null);
    setFetchedModels([]);
    setPayloadFields({});
    setEnvName("");
    setDescription("");
    if (activeService === "llm") {
      applyLlmPreset(LLM_PROVIDER_PRESETS[0]!);
    } else if (activeService === "agent") {
      setBaseUrl("");
      applyAgentPreset(AGENT_PROVIDER_PRESETS[0]!);
    } else {
      setProvider(activeService);
      setName("");
      setAuthType(defaultAuthTypeForService(activeService));
      setBaseUrl("");
    }
    setShowFormModal(true);
  }

  function openEditModal(item: PublicCredentialRecord) {
    setEditingItem(item);
    setFormError(null);
    setMissingFields(new Set());
    setProbeStatus(null);
    setFetchedModels([]);
    setProvider(item.provider);
    setName(item.name);
    setAuthType(item.authType);
    setApiProtocol(
      item.metadata.apiProtocol ??
        (item.provider.toLowerCase() === "anthropic" ? "anthropic" : "openai-compatible"),
    );
    setBaseUrl(item.metadata.baseUrl ?? "");
    setEnvName(item.metadata.envName ?? "");
    setDescription(item.metadata.description ?? "");

    const decrypted = unlockedSecrets[item.id];
    if (decrypted) {
      setPayloadFields({ ...decrypted });
    } else {
      // Pre-fill non-sensitive public metadata fields when locked
      const initial: Record<string, string> = {};
      if (item.metadata.headerName) initial.headerName = item.metadata.headerName;
      if (item.metadata.username) initial.username = item.metadata.username;
      if (item.metadata.clientId) initial.clientId = item.metadata.clientId;
      if (item.metadata.tokenUrl) initial.tokenUrl = item.metadata.tokenUrl;
      setPayloadFields(initial);
    }
    setShowFormModal(true);
  }

  async function handleProbe() {
    if (!baseUrl.trim()) {
      setProbeStatus({ ok: false, text: "Enter Base URL first" });
      return;
    }
    setProbing(true);
    setProbeStatus(null);
    try {
      const secret = extractPrimarySecret(authType, payloadFields).trim();
      const res = await api.probeCredential({
        baseUrl: baseUrl.trim(),
        secret: secret || undefined,
        provider,
        apiProtocol,
      });
      if (res.ok) {
        setFetchedModels(res.models);
        setProbeStatus({
          ok: true,
          text: `Connected — ${res.models.length} model${res.models.length === 1 ? "" : "s"} found`,
        });
      } else {
        setProbeStatus({ ok: false, text: res.error ?? "Connection failed" });
      }
    } catch (err) {
      setProbeStatus({ ok: false, text: err instanceof Error ? err.message : "Probe failed" });
    } finally {
      setProbing(false);
    }
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setFormError(null);

    const fields = AUTH_PAYLOAD_FIELDS[authType];
    const cleanPayload: Record<string, string> = {};
    for (const f of fields) {
      const v = (payloadFields[f.key] ?? "").trim();
      if (v) cleanPayload[f.key] = v;
    }

    const isEditingLocked = Boolean(editingItem && !unlockedSecrets[editingItem.id]);
    const missing = new Set<string>();
    if (!name.trim()) missing.add("name");
    if (!provider.trim()) missing.add("provider");
    for (const f of fields) {
      const keepExistingSecret =
        isEditingLocked && editingItem?.authType === authType && f.inputType !== "text";
      if (f.required && !keepExistingSecret && !cleanPayload[f.key]) {
        missing.add(`payload:${f.key}`);
      }
    }
    if (missing.size > 0) {
      setMissingFields(missing);
      if (missing.has("name")) nameInputRef.current?.focus();
      else if (missing.has("provider")) providerInputRef.current?.focus();
      return;
    }

    const modalSvc = editingItem?.serviceType ?? activeService;
    const ownerUserId = editingItem
      ? editingItem.metadata.ownerUserId
      : !isAdmin && currentUser
        ? currentUser.userId
        : undefined;
    const metadata = {
      ...(modalSvc === "llm" ? { apiProtocol } : {}),
      ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
      ...(envName.trim() ? { envName: envName.trim() } : {}),
      ...(modalSvc === "agent" && description.trim() ? { description: description.trim() } : {}),
      ...(ownerUserId ? { ownerUserId } : {}),
    };

    try {
      if (editingItem) {
        await api.updateCredential(editingItem.id, {
          name: name.trim(),
          authType,
          provider: provider.trim() || editingItem.serviceType,
          payload: cleanPayload,
          metadata,
        });
        if (isUnlocked) {
          setUnlockedSecrets((prev) => ({
            ...prev,
            [editingItem.id]: { ...(prev[editingItem.id] ?? {}), ...cleanPayload },
          }));
        }
      } else {
        await api.createCredential({
          name: name.trim(),
          serviceType: activeService,
          authType,
          provider: provider.trim() || activeService,
          payload: cleanPayload,
          metadata,
        });
      }
      setShowFormModal(false);
      await load();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to save credential");
    }
  }

  async function handleUnlockSubmit(e: FormEvent) {
    e.preventDefault();
    setUnlockError(null);
    try {
      const res = await api.unlockCredentials(unlockPassword);
      setUnlockedSecrets(res.secrets);
      setUnlockRemainingSec(res.ttlSec);
      setUnlockPassword("");
      setShowUnlockModal(false);
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : "Invalid password");
    }
  }

  async function handleCopy(item: PublicCredentialRecord) {
    const payload = unlockedSecrets[item.id];
    const secret = extractPrimarySecret(item.authType, payload);
    if (!secret) return;
    await navigator.clipboard.writeText(secret);
    setCopiedId(item.id);
    setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 1500);
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    const id = deleteTarget.id;
    setDeleting(true);
    try {
      await api.deleteCredential(id);
      setDeleteTarget(null);
      setUnlockedSecrets((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      await load();
    } finally {
      setDeleting(false);
    }
  }

  const activeCategory = SERVICE_CATEGORIES.find((c) => c.service === activeService)!;
  const filteredItems = items.filter((i) => i.serviceType === activeService);
  const modalService = editingItem?.serviceType ?? activeService;
  const modalServiceLabel =
    SERVICE_CATEGORIES.find((c) => c.service === modalService)?.label ?? modalService;
  const allowedAuthTypes = ALLOWED_AUTH_TYPES_BY_SERVICE[modalService];
  const authFields = AUTH_PAYLOAD_FIELDS[authType];
  const editingLocked = Boolean(editingItem && !unlockedSecrets[editingItem.id]);

  return (
    <main className="flex-1 overflow-y-auto p-6">
      <div className="w-full space-y-5">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border pb-3">
          <div className="flex items-center gap-2.5">
            <KeyRound className="h-5 w-5 text-indigo-400" />
            <div>
              <h1 className="text-lg font-semibold leading-tight">Credentials</h1>
              <p className="text-xs text-muted-foreground">
                Encrypted with AES-256-GCM. Secrets stay on the local runtime and never enter LLM
                context.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {isUnlocked ? (
              <button
                type="button"
                onClick={lockNow}
                className="flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-400 hover:bg-amber-500/20"
              >
                <LockOpen className="h-3.5 w-3.5" />
                <span className="font-mono">{formatCountdown(unlockRemainingSec)}</span>
                <span>Lock</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setUnlockPassword("");
                  setUnlockError(null);
                  setShowUnlockModal(true);
                }}
                className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <Lock className="h-3.5 w-3.5" />
                <span>Unlock Secrets</span>
              </button>
            )}
            <button
              type="button"
              onClick={openCreateModal}
              className="flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New Credential</span>
            </button>
          </div>
        </div>

        {/* Service Type Filter Pill Bar */}
        <div className="flex flex-wrap items-center gap-1.5">
          {SERVICE_CATEGORIES.map(({ service, label }) => {
            const count = items.filter((i) => i.serviceType === service).length;
            const active = activeService === service;
            return (
              <button
                key={service}
                type="button"
                onClick={() => selectServiceTab(service)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition ${
                  active
                    ? "border-indigo-500 bg-indigo-600 text-white"
                    : "border-border bg-card text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>{label}</span>
                <span
                  className={`rounded-full px-1.5 py-0.2 text-[10px] ${
                    active ? "bg-white/20 text-white" : "bg-muted text-muted-foreground"
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {/* Single Table for Active Service Type */}
        {filteredItems.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-4 py-10 text-center text-xs text-muted-foreground">
            No {activeCategory.label} credentials configured yet. Click{" "}
            <span className="font-medium text-foreground">+ New Credential</span> to add one.
          </div>
        ) : (
          <div className="overflow-hidden rounded-lg border border-border bg-card">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/40 text-[11px] uppercase tracking-wider text-muted-foreground">
                <tr>
                  <th className="px-3.5 py-2.5 font-medium">Name</th>
                  <th className="px-3.5 py-2.5 font-medium">Provider</th>
                  <th className="px-3.5 py-2.5 font-medium">Auth Type</th>
                  <th className="px-3.5 py-2.5 font-medium">Secret Key</th>
                  <th className="px-3.5 py-2.5 font-medium">Model / Endpoint</th>
                  <th className="px-3.5 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {filteredItems.map((c) => {
                  const isShared = !c.metadata.ownerUserId;
                  const canModify = isAdmin || !isShared;
                  const canCopy =
                    isUnlocked &&
                    c.authType !== "none" &&
                    Boolean(extractPrimarySecret(c.authType, unlockedSecrets[c.id]));
                  return (
                    <tr key={c.id} className="hover:bg-accent/30">
                      <td className="px-3.5 py-2.5 font-medium">
                        <div className="flex items-center gap-2">
                          {canModify ? (
                            <button
                              type="button"
                              onClick={() => openEditModal(c)}
                              className="flex items-center gap-2 text-left hover:text-indigo-400"
                            >
                              <ProviderIcon provider={c.provider} />
                              <span className="underline-offset-2 hover:underline">{c.name}</span>
                            </button>
                          ) : (
                            <span className="flex items-center gap-2">
                              <ProviderIcon provider={c.provider} />
                              <span>{c.name}</span>
                            </span>
                          )}
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                            {isShared ? "Shared" : "Personal"}
                          </span>
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5 text-muted-foreground">{c.provider}</td>
                      <td className="px-3.5 py-2.5">
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                          {AUTH_TYPE_LABELS[c.authType]}
                        </span>
                      </td>
                      <td className="px-3.5 py-2.5 font-mono text-muted-foreground">
                        <div className="inline-flex items-center gap-1.5">
                          {c.metadata.username && (
                            <span className="text-foreground">{c.metadata.username} ·</span>
                          )}
                          <span>{c.metadata.keyPreview ?? "—"}</span>
                          {canCopy && (
                            <button
                              type="button"
                              title="Copy secret"
                              onClick={() => void handleCopy(c)}
                              className="rounded border border-border p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                            >
                              {copiedId === c.id ? (
                                <Check className="h-3 w-3 text-emerald-400" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="max-w-52 truncate px-3.5 py-2.5 font-mono text-[11px] text-muted-foreground">
                        {c.metadata.baseUrl ?? "—"}
                      </td>
                      <td className="px-3.5 py-2.5 text-right">
                        {canModify && (
                          <button
                            type="button"
                            title="Delete"
                            onClick={() => setDeleteTarget(c)}
                            className="rounded border border-border p-1 text-muted-foreground hover:border-destructive/50 hover:text-destructive"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Create / Edit Modal (locked to activeService; no category switcher) */}
      {showFormModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs">
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-border bg-card shadow-2xl">
            <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
              <h2 className="text-sm font-semibold">
                {editingItem
                  ? `Edit ${modalServiceLabel} Credential`
                  : `New ${modalServiceLabel} Credential`}
              </h2>
              <button
                type="button"
                onClick={() => setShowFormModal(false)}
                className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form noValidate onSubmit={handleSave} className="space-y-4 p-5 text-xs">
              {/* LLM Provider Preset Cards (4 x 4) */}
              {modalService === "llm" && (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {LLM_PROVIDER_PRESETS.map((p) => {
                    const selected = provider === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => applyLlmPreset(p)}
                        className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition ${
                          selected
                            ? "border-indigo-500 bg-indigo-500/10 text-foreground"
                            : "border-border bg-background/50 text-muted-foreground hover:border-border/80 hover:text-foreground"
                        }`}
                      >
                        <ProviderIcon provider={p.id} />
                        <span className="truncate font-medium">{p.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Agent Platform & Protocol Preset Cards */}
              {modalService === "agent" && (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {AGENT_PROVIDER_PRESETS.map((p) => {
                    const selected = provider === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => applyAgentPreset(p)}
                        className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition ${
                          selected
                            ? "border-indigo-500 bg-indigo-500/10 text-foreground"
                            : "border-border bg-background/50 text-muted-foreground hover:border-border/80 hover:text-foreground"
                        }`}
                      >
                        <ProviderIcon provider={p.id} />
                        <span className="truncate font-medium">{p.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="text-muted-foreground">
                    Name<span className="ml-0.5 text-destructive">*</span>
                  </span>
                  <input
                    ref={nameInputRef}
                    placeholder={
                      modalService === "llm" ? "e.g. OpenAI Main" : `e.g. Prod ${modalServiceLabel}`
                    }
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      clearMissing("name");
                    }}
                    className={`w-full rounded-md border bg-background px-3 py-1.5 text-sm outline-none ${fieldBorder("name")}`}
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-muted-foreground">
                    Provider<span className="ml-0.5 text-destructive">*</span>
                  </span>
                  <input
                    ref={providerInputRef}
                    placeholder={modalService === "llm" ? "openai / deepseek" : modalService}
                    value={provider}
                    onChange={(e) => {
                      setProvider(e.target.value);
                      clearMissing("provider");
                    }}
                    className={`w-full rounded-md border bg-background px-3 py-1.5 text-sm outline-none ${fieldBorder("provider")}`}
                  />
                </label>
              </div>

              {/* Auth Type & LLM API Protocol */}
              <div
                className={
                  modalService === "llm" ? "grid grid-cols-1 gap-3 sm:grid-cols-2" : "block"
                }
              >
                <label className="block space-y-1">
                  <span className="text-muted-foreground">Auth Type</span>
                  <select
                    value={authType}
                    onChange={(e) => {
                      setAuthType(e.target.value as CredentialAuthType);
                      setPayloadFields({});
                    }}
                    className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm outline-none"
                  >
                    {allowedAuthTypes.map((at) => (
                      <option key={at} value={at}>
                        {AUTH_TYPE_LABELS[at]}
                      </option>
                    ))}
                  </select>
                </label>

                {modalService === "llm" && (
                  <label className="block space-y-1">
                    <span className="text-muted-foreground">API Protocol</span>
                    <select
                      value={apiProtocol}
                      onChange={(e) => setApiProtocol(e.target.value as LlmApiProtocol)}
                      className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm outline-none"
                    >
                      {(Object.keys(LLM_API_PROTOCOL_LABELS) as LlmApiProtocol[]).map((proto) => (
                        <option key={proto} value={proto}>
                          {LLM_API_PROTOCOL_LABELS[proto]}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              {/* Dynamic Auth Payload Fields */}
              {authFields.length > 0 && (
                <div className="space-y-3">
                  {authFields.map((field) => {
                    const keepExisting =
                      editingLocked &&
                      editingItem?.authType === authType &&
                      field.inputType !== "text";
                    return (
                      <label key={field.key} className="block space-y-1">
                        <span className="text-muted-foreground">
                          {field.label}
                          {field.required && !keepExisting && (
                            <span className="ml-0.5 text-destructive">*</span>
                          )}
                          {keepExisting ? " (leave blank to keep existing)" : ""}
                        </span>
                        {field.inputType === "textarea" ? (
                          <textarea
                            rows={4}
                            placeholder={field.placeholder}
                            value={payloadFields[field.key] ?? ""}
                            onChange={(e) => {
                              setPayloadFields((prev) => ({
                                ...prev,
                                [field.key]: e.target.value,
                              }));
                              clearMissing(`payload:${field.key}`);
                            }}
                            className={`w-full rounded-md border bg-background px-3 py-1.5 font-mono text-xs outline-none ${fieldBorder(`payload:${field.key}`)}`}
                          />
                        ) : (
                          <input
                            type={field.inputType}
                            placeholder={keepExisting ? "•••••••• (unchanged)" : field.placeholder}
                            value={payloadFields[field.key] ?? ""}
                            onChange={(e) => {
                              setPayloadFields((prev) => ({
                                ...prev,
                                [field.key]: e.target.value,
                              }));
                              clearMissing(`payload:${field.key}`);
                            }}
                            className={`w-full rounded-md border bg-background px-3 py-1.5 font-mono text-sm outline-none ${fieldBorder(`payload:${field.key}`)}`}
                          />
                        )}
                      </label>
                    );
                  })}
                </div>
              )}

              {/* LLM-specific Endpoint & Model Probe */}
              {modalService === "llm" && (
                <>
                  <div className="space-y-1">
                    <span className="text-muted-foreground">Base URL</span>
                    <div className="flex gap-2">
                      <input
                        placeholder="https://api.openai.com/v1"
                        value={baseUrl}
                        onChange={(e) => {
                          setBaseUrl(e.target.value);
                          setProbeStatus(null);
                        }}
                        className="flex-1 rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs outline-none"
                      />
                      <button
                        type="button"
                        disabled={probing}
                        onClick={() => void handleProbe()}
                        className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-accent disabled:opacity-50"
                      >
                        {probing ? (
                          <RefreshCw className="h-3 w-3 animate-spin" />
                        ) : probeStatus?.ok ? (
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                        ) : probeStatus && !probeStatus.ok ? (
                          <X className="h-3.5 w-3.5 text-destructive" />
                        ) : (
                          <RefreshCw className="h-3 w-3" />
                        )}
                        <span>Test & Fetch Models</span>
                      </button>
                    </div>
                    {probeStatus && !probeStatus.ok && (
                      <p className="text-[11px] text-destructive">{probeStatus.text}</p>
                    )}
                    {fetchedModels.length > 0 && (
                      <div className="mt-2 space-y-1">
                        <span className="text-muted-foreground">
                          Available Models ({fetchedModels.length})
                        </span>
                        <select
                          aria-label="Available models preview"
                          defaultValue={fetchedModels[0]}
                          className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs outline-none"
                        >
                          {fetchedModels.map((m) => (
                            <option key={m} value={m}>
                              {m}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                </>
              )}

              {modalService === "agent" && (
                <div className="space-y-3">
                  <p className="rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                    Endpoint URLs and Agent IDs are configured under{" "}
                    <span className="font-medium text-foreground">Agents → External</span>; this
                    entry stores authentication credentials only.
                  </p>
                  <label className="block space-y-1">
                    <span className="text-muted-foreground">Description</span>
                    <input
                      placeholder="Short note for this agent credential"
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-xs outline-none"
                    />
                  </label>
                </div>
              )}

              {(modalService === "mcp" ||
                modalService === "datasource" ||
                modalService === "ssh" ||
                modalService === "other") && (
                <div className="space-y-3">
                  <label className="block space-y-1">
                    <span className="text-muted-foreground">Server URL (for reference only)</span>
                    <input
                      placeholder={
                        modalService === "mcp"
                          ? "https://mcp.example.com/mcp"
                          : modalService === "datasource"
                            ? "postgres://db.internal:5432/app"
                            : modalService === "ssh"
                              ? "ssh://ops@10.0.0.12:22"
                              : "https://service.example.com"
                      }
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs outline-none"
                    />
                  </label>
                  {modalService === "mcp" && (
                    <label className="block space-y-1">
                      <span className="text-muted-foreground">Stdio Env Name</span>
                      <input
                        placeholder="MCP_API_KEY"
                        value={envName}
                        onChange={(e) => setEnvName(e.target.value)}
                        className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs outline-none"
                      />
                    </label>
                  )}
                </div>
              )}

              {formError && (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
                  {formError}
                </div>
              )}

              <div className="flex justify-end gap-2 border-t border-border pt-3">
                <button
                  type="button"
                  onClick={() => setShowFormModal(false)}
                  className="rounded-md border border-border px-3 py-1.5 hover:bg-accent"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-md bg-indigo-600 px-3.5 py-1.5 font-medium text-white hover:bg-indigo-500"
                >
                  Save
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Unlock Secrets Modal */}
      {showUnlockModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-xl border border-border bg-card shadow-2xl">
            <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Lock className="h-4 w-4 text-amber-400" />
                <span>Unlock Secrets</span>
              </div>
              <button
                type="button"
                onClick={() => setShowUnlockModal(false)}
                className="rounded p-1 text-muted-foreground hover:bg-accent"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleUnlockSubmit} className="space-y-3 p-5 text-xs">
              <p className="text-muted-foreground">
                Re-enter your local Nango login password to unlock plaintext secrets for 5 minutes.
              </p>
              <input
                type="password"
                required
                autoFocus
                placeholder="Confirm login password"
                value={unlockPassword}
                onChange={(e) => setUnlockPassword(e.target.value)}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none"
              />
              {unlockError && (
                <div className="rounded border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-destructive">
                  {unlockError}
                </div>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowUnlockModal(false)}
                  className="rounded-md border border-border px-3 py-1.5 hover:bg-accent"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-md bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-500"
                >
                  Unlock
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <DeleteConfirmDialog
        open={Boolean(deleteTarget)}
        title="Delete credential"
        description={
          <>
            Permanently delete <strong>{deleteTarget?.name}</strong>? This cannot be undone.
          </>
        }
        deleting={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </main>
  );
}
