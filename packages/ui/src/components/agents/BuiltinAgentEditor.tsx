// Dedicated two-column Built-in Agent Editor with co-editing, tool bindings, and CRUD actions.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { alphabeticCompare, type PublicCredentialRecord } from "@nango/shared";
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
} from "lucide-react";
import { api } from "../../lib/api";
import { sanitizeDraft, useCoeditingStore } from "../../store/coediting";
import { useWorkbenchStore } from "../../store/workbench";
import { DeleteConfirmDialog } from "../DeleteConfirmDialog";
import { AgentIconPicker } from "./AgentIconPicker";
import { AgentToolTabs, type BuiltinCapabilityItem } from "./AgentToolTabs";
import { PromptPreview } from "./PromptPreview";

interface BuiltinAgentEditorProps {
  agentId: string;
  baseline: Record<string, unknown>;
  isNew?: boolean;
}

const AGENT_FIELDS = [
  "name",
  "icon",
  "role",
  "description",
  "strategy",
  "credentialId",
  "provider",
  "model",
  "maxSteps",
  "toolTimeoutSec",
  "approvalMode",
  "allowWrites",
  "allowedTools",
  "toolDiscoveryMode",
  "mcpServers",
  "toolGroups",
  "skills",
  "kbs",
  "sshHosts",
  "dataSources",
  "systemPrompt",
] as const;

function generateUniqueAgentId(name: string, existingIds: ReadonlySet<string>): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  const base =
    slug && /^[a-z0-9]/.test(slug) ? slug : `agent-${Math.random().toString(36).slice(2, 8)}`;
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `agent-${Date.now().toString(36)}`;
}

function Section({
  title,
  count,
  defaultOpen = true,
  children,
}: {
  title: string;
  count?: { selected: number; total: number };
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="border-b border-border/60">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 bg-muted/25 px-4 py-2 text-left text-xs font-semibold uppercase tracking-wider text-muted-foreground hover:bg-muted/40"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" />
        )}
        <span>{title}</span>
        {count && (
          <span className="font-normal tabular-nums text-muted-foreground/70">
            ({count.selected}/{count.total})
          </span>
        )}
      </button>
      {open && <div className="space-y-3 px-4 py-3">{children}</div>}
    </div>
  );
}

export function BuiltinAgentEditor({ agentId, baseline, isNew = false }: BuiltinAgentEditorProps) {
  const { workspace, refreshWorkspace, selectItem, setEditorDirty } = useWorkbenchStore();
  const registerEditor = useCoeditingStore((s) => s.registerEditor);
  const unregisterEditor = useCoeditingStore((s) => s.unregisterEditor);
  const setWorkspaceContext = useCoeditingStore((s) => s.setWorkspaceContext);

  const [draft, setDraft] = useState<Record<string, unknown>>(baseline);
  const [llmCreds, setLlmCreds] = useState<PublicCredentialRecord[]>([]);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelHint, setModelHint] = useState<string | null>(null);
  const [aiProposed, setAiProposed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [rightTab, setRightTab] = useState<"prompt" | "preview">("prompt");
  const [previewRefreshKey, setPreviewRefreshKey] = useState(0);
  const [deleting, setDeleting] = useState(false);
  const [missingFields, setMissingFields] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const baselineRef = useRef(baseline);
  const nameRef = useRef<HTMLInputElement>(null);
  const credSelectRef = useRef<HTMLSelectElement>(null);
  const modelRef = useRef<HTMLInputElement>(null);
  const modelComboRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    baselineRef.current = baseline;
  }, [baseline]);

  useEffect(() => {
    let active = true;
    api
      .listCredentials()
      .then((res) => {
        if (active) setLlmCreds(res.items.filter((c) => c.serviceType === "llm"));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const selectedCredRef = String(draft.credentialId ?? "");
  const matchedCred = useMemo(
    () => llmCreds.find((c) => c.name === selectedCredRef || c.id === selectedCredRef),
    [llmCreds, selectedCredRef],
  );

  const loadModelsForCred = useCallback(async (credRef: string) => {
    if (!credRef) {
      setFetchedModels([]);
      setModelDropdownOpen(false);
      setModelHint(null);
      return;
    }
    setLoadingModels(true);
    setModelHint(null);
    try {
      const res = await api.fetchCredentialModels(credRef);
      if (res.ok) {
        setFetchedModels(res.models);
        setModelDropdownOpen(res.models.length > 0);
        setModelHint(res.models.length === 0 ? "No models returned" : null);
      } else {
        setFetchedModels([]);
        setModelDropdownOpen(false);
        setModelHint(res.error ?? "Could not fetch models");
      }
    } catch (err) {
      setFetchedModels([]);
      setModelDropdownOpen(false);
      setModelHint(err instanceof Error ? err.message : "Could not fetch models");
    } finally {
      setLoadingModels(false);
    }
  }, []);

  useEffect(() => {
    if (!modelDropdownOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (modelComboRef.current && !modelComboRef.current.contains(e.target as Node)) {
        setModelDropdownOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [modelDropdownOpen]);

  // Register on Editor Stack so AI propose_page_edit / discard_page_edit target this editor.
  useEffect(() => {
    const instanceId = `agent:${agentId}`;
    const allowed = new Set<string>(AGENT_FIELDS);
    registerEditor({
      instanceId,
      resourceType: "agent",
      resourceId: agentId,
      applyDraft: (patch) => {
        const applied: string[] = [];
        setDraft((prev) => {
          const next = { ...prev };
          for (const [k, v] of Object.entries(patch)) {
            if (allowed.has(k)) {
              next[k] = v;
              applied.push(k);
            }
          }
          return next;
        });
        if (applied.length > 0) setAiProposed(true);
        return applied;
      },
      discardDraft: () => {
        setDraft(baselineRef.current);
        setAiProposed(false);
      },
    });
    return () => unregisterEditor(instanceId);
  }, [agentId, registerEditor, unregisterEditor]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setWorkspaceContext({
        view: "agent-editor",
        resourceType: "agent",
        resourceId: isNew ? "__new__" : agentId,
        draft: sanitizeDraft(draft),
      });
    }, 150);
    return () => clearTimeout(timer);
  }, [agentId, draft, isNew, setWorkspaceContext]);

  const dirty = useMemo(() => {
    for (const key of AGENT_FIELDS) {
      if (JSON.stringify(baseline[key]) !== JSON.stringify(draft[key])) {
        return true;
      }
    }
    return false;
  }, [baseline, draft]);

  useEffect(() => {
    setEditorDirty(dirty);
    return () => setEditorDirty(false);
  }, [dirty, setEditorDirty]);

  const filteredModels = useMemo(() => {
    if (fetchedModels.length === 0) return [];
    const q = String(draft.model ?? "")
      .trim()
      .toLowerCase();
    return q ? fetchedModels.filter((m) => m.toLowerCase().includes(q)) : fetchedModels;
  }, [fetchedModels, draft.model]);

  const selectedAllowedTools = Array.isArray(draft.allowedTools)
    ? (draft.allowedTools as string[])
    : [];
  const selectedMcp = Array.isArray(draft.mcpServers) ? (draft.mcpServers as string[]) : [];
  const selectedGroups = Array.isArray(draft.toolGroups) ? (draft.toolGroups as string[]) : [];
  const selectedSkills = Array.isArray(draft.skills) ? (draft.skills as string[]) : [];
  const selectedKbs = Array.isArray(draft.kbs) ? (draft.kbs as string[]) : [];
  const selectedSshHosts = Array.isArray(draft.sshHosts) ? (draft.sshHosts as string[]) : [];
  const selectedDataSources = Array.isArray(draft.dataSources)
    ? (draft.dataSources as string[])
    : [];
  const mcpList = workspace?.mcpServers ?? [];
  const toolGroupList = workspace?.toolGroups ?? [];
  const skillList = workspace?.skills ?? [];
  const kbList = workspace?.kbs ?? [];
  const sshHostList = workspace?.sshHosts ?? [];
  const dataSourceList = workspace?.dataSources ?? [];

  function toggleArrayField(
    field: "mcpServers" | "toolGroups" | "skills" | "kbs" | "sshHosts" | "dataSources",
    id: string,
  ) {
    const current = Array.isArray(draft[field]) ? (draft[field] as string[]) : [];
    const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
    setDraft({ ...draft, [field]: next });
  }

  function toggleBuiltinTool(item: BuiltinCapabilityItem) {
    const current = new Set(selectedAllowedTools);
    const enabled =
      item.id === "write_file"
        ? Boolean(draft.allowWrites) || current.has("write_file")
        : current.has(item.id);
    if (enabled) {
      for (const t of item.tools) current.delete(t);
    } else {
      for (const t of item.tools) current.add(t);
    }
    const nextTools = [...current].sort(alphabeticCompare);
    setDraft({
      ...draft,
      allowedTools: nextTools.length > 0 ? nextTools : undefined,
      ...(item.id === "write_file" ? { allowWrites: !enabled } : {}),
    });
  }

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

  async function handleSave() {
    setError(null);
    const cleanName = String(draft.name ?? "").trim();
    const cleanCred = String(draft.credentialId ?? "").trim();
    const cleanModel = String(draft.model ?? "").trim();
    const missing = new Set<string>();
    if (!cleanName) missing.add("name");
    if (!cleanCred) missing.add("credentialId");
    if (!cleanModel) missing.add("model");
    if (missing.size > 0) {
      setMissingFields(missing);
      if (missing.has("name")) nameRef.current?.focus();
      else if (missing.has("credentialId")) credSelectRef.current?.focus();
      else if (missing.has("model")) modelRef.current?.focus();
      return;
    }

    const existingIds = new Set((workspace?.agents ?? []).map((a) => a.id));
    const targetId = isNew ? generateUniqueAgentId(cleanName, existingIds) : agentId;
    const payload: Record<string, unknown> = {
      ...draft,
      name: cleanName,
      icon: String(draft.icon ?? "").trim() || undefined,
    };

    setSaving(true);
    try {
      const saved = await api.saveAgent(targetId, payload);
      setDraft({ ...saved.item });
      setAiProposed(false);
      setEditorDirty(false);
      await refreshWorkspace();
      if (isNew) selectItem(saved.item.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save agent");
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmDelete() {
    if (isNew || agentId === "supervisor") return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteAgent(agentId);
      setDeleteOpen(false);
      setEditorDirty(false);
      await refreshWorkspace();
      selectItem(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete agent");
    } finally {
      setDeleting(false);
    }
  }

  const canDelete = !isNew && agentId !== "supervisor";

  return (
    <main className="flex flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => selectItem(null)}
            title="Back"
            aria-label="Back to agents"
            className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          <div className="min-w-0">
            <h1 className="truncate text-sm font-semibold">
              {isNew ? "New Agent" : String(draft.name ?? agentId)}
              {!isNew && (
                <span className="ml-1.5 font-mono text-[11px] font-normal text-muted-foreground">
                  ({agentId})
                </span>
              )}
            </h1>
            {aiProposed && (
              <p className="mt-0.5 text-[11px] text-amber-400">
                AI proposed draft changes — click Save to persist.
              </p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {dirty && (
            <button
              type="button"
              onClick={() => {
                setDraft(baseline);
                setAiProposed(false);
                setError(null);
              }}
              className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-accent"
            >
              <RotateCcw className="h-3.5 w-3.5" /> Discard
            </button>
          )}
          <button
            type="button"
            disabled={(!dirty && !isNew) || saving}
            onClick={() => void handleSave()}
            className={`flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition disabled:opacity-40 ${
              dirty || isNew
                ? "bg-amber-500 text-black hover:bg-amber-400"
                : "bg-secondary text-secondary-foreground"
            }`}
          >
            <Save className="h-3.5 w-3.5" />
            <span>{saving ? "Saving…" : "Save"}</span>
          </button>
          {canDelete && (
            <button
              type="button"
              disabled={deleting}
              onClick={() => setDeleteOpen(true)}
              title="Delete agent"
              className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground hover:border-destructive/50 hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="mx-4 mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto lg:grid-cols-2 lg:overflow-hidden">
        {/* LEFT COLUMN */}
        <div className="flex min-h-0 flex-col border-border/60 lg:overflow-hidden lg:border-r">
          <Section title="Basic">
            <div className="flex items-center gap-2 text-xs">
              <label htmlFor="agent-name" className="w-24 shrink-0 text-muted-foreground">
                Name
                <span className="ml-0.5 text-destructive">*</span>
              </label>
              <input
                ref={nameRef}
                id="agent-name"
                value={String(draft.name ?? "")}
                onChange={(e) => {
                  setDraft({ ...draft, name: e.target.value });
                  clearMissing("name");
                }}
                placeholder="e.g. Data Analyst"
                className={`h-8 flex-1 rounded-md border bg-background px-2.5 text-xs outline-none ${fieldBorder("name")}`}
              />
              <AgentIconPicker
                value={typeof draft.icon === "string" ? draft.icon : undefined}
                onChange={(next) => setDraft({ ...draft, icon: next })}
              />
            </div>

            <div className="flex items-center gap-2 text-xs">
              <label htmlFor="agent-role" className="w-24 shrink-0 text-muted-foreground">
                Role
              </label>
              <select
                id="agent-role"
                value={String(draft.role ?? "specialist")}
                onChange={(e) => setDraft({ ...draft, role: e.target.value })}
                className="h-8 flex-1 rounded-md border border-input bg-background px-2.5 text-xs outline-none"
              >
                <option value="specialist">Specialist</option>
                <option value="supervisor">Supervisor</option>
                <option value="secretary">Secretary</option>
                <option value="evaluator">Evaluator</option>
                <option value="tester">Tester</option>
              </select>
              <label htmlFor="agent-strategy" className="shrink-0 pl-1 text-muted-foreground">
                Strategy
              </label>
              <select
                id="agent-strategy"
                value={String(draft.strategy ?? "react")}
                onChange={(e) => setDraft({ ...draft, strategy: e.target.value })}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs outline-none"
              >
                <option value="react">react</option>
                <option value="plan_execute">plan_execute</option>
                <option value="supervisor">supervisor</option>
              </select>
            </div>

            <div className="flex items-center gap-2 text-xs">
              <label htmlFor="agent-desc" className="w-24 shrink-0 text-muted-foreground">
                Description
              </label>
              <input
                id="agent-desc"
                value={String(draft.description ?? "")}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                placeholder="One-sentence summary of the agent's responsibility"
                className="h-8 flex-1 rounded-md border border-input bg-background px-2.5 text-xs outline-none"
              />
            </div>

            <div className="flex items-center gap-2 text-xs">
              <label htmlFor="agent-cred" className="w-24 shrink-0 text-muted-foreground">
                Provider
                <span className="ml-0.5 text-destructive">*</span>
              </label>
              <select
                ref={credSelectRef}
                id="agent-cred"
                value={matchedCred?.name ?? selectedCredRef}
                onChange={(e) => {
                  const val = e.target.value;
                  const cred = llmCreds.find((c) => c.name === val || c.id === val);
                  setFetchedModels([]);
                  setModelDropdownOpen(false);
                  setModelHint(null);
                  setDraft({
                    ...draft,
                    credentialId: cred ? cred.name : val || undefined,
                    provider: cred ? cred.provider : undefined,
                  });
                  clearMissing("credentialId");
                }}
                className={`h-8 flex-1 rounded-md border bg-background px-2.5 text-xs outline-none ${fieldBorder("credentialId")}`}
              >
                <option value="">
                  {llmCreds.length === 0
                    ? "No LLM credentials — add one in Credentials first"
                    : "Select LLM credential…"}
                </option>
                {llmCreds.map((c) => (
                  <option key={c.id} value={c.name}>
                    {c.name} ({c.provider})
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1 text-xs">
              <div className="flex items-center gap-2">
                <label htmlFor="agent-model" className="w-24 shrink-0 text-muted-foreground">
                  Model ID
                  <span className="ml-0.5 text-destructive">*</span>
                </label>
                <div ref={modelComboRef} className="relative flex flex-1 items-center gap-1.5">
                  <input
                    ref={modelRef}
                    id="agent-model"
                    autoComplete="off"
                    value={String(draft.model ?? "")}
                    onFocus={() => {
                      if (fetchedModels.length > 0) setModelDropdownOpen(true);
                    }}
                    onChange={(e) => {
                      setDraft({ ...draft, model: e.target.value });
                      clearMissing("model");
                      if (fetchedModels.length > 0) setModelDropdownOpen(true);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setModelDropdownOpen(false);
                    }}
                    placeholder="e.g. gpt-4o, claude-sonnet-4-5"
                    className={`h-8 min-w-0 flex-1 rounded-md border bg-background px-2.5 font-mono text-xs outline-none focus:border-indigo-400 ${fieldBorder("model")}`}
                  />
                  <button
                    type="button"
                    disabled={!selectedCredRef || loadingModels}
                    onClick={() => void loadModelsForCred(selectedCredRef)}
                    title="Fetch models"
                    className="flex h-8 shrink-0 items-center gap-1 rounded-md border border-border px-2.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${loadingModels ? "animate-spin" : ""}`} />
                    <span>Fetch</span>
                    {fetchedModels.length > 0 && (
                      <span className="rounded bg-muted px-1 font-mono text-[10px] tabular-nums text-foreground/80">
                        {fetchedModels.length}
                      </span>
                    )}
                  </button>

                  {modelDropdownOpen && fetchedModels.length > 0 && (
                    <div className="absolute left-0 right-0 top-9 z-30 max-h-56 overflow-y-auto rounded-md border border-border bg-card py-1 shadow-lg">
                      {filteredModels.length === 0 ? (
                        <div className="px-3 py-2 text-[11px] text-muted-foreground">
                          No matching models
                        </div>
                      ) : (
                        filteredModels.map((m) => (
                          <button
                            key={m}
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              setDraft({ ...draft, model: m });
                              setModelDropdownOpen(false);
                            }}
                            className={`block w-full truncate px-3 py-1.5 text-left font-mono text-xs hover:bg-accent ${
                              draft.model === m ? "bg-accent/60 font-medium text-foreground" : ""
                            }`}
                          >
                            {m}
                          </button>
                        ))
                      )}
                    </div>
                  )}
                </div>
              </div>
              {modelHint && (
                <div className="flex items-center gap-2">
                  <span className="w-24 shrink-0" />
                  <span className="text-[11px] text-muted-foreground">{modelHint}</span>
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <label htmlFor="agent-approval" className="w-24 shrink-0 text-muted-foreground">
                  Tool Approval
                </label>
                <select
                  id="agent-approval"
                  value={String(draft.approvalMode ?? "auto")}
                  onChange={(e) => setDraft({ ...draft, approvalMode: e.target.value })}
                  className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs outline-none"
                >
                  <option value="auto">Auto</option>
                  <option value="never">Never</option>
                </select>
              </div>

              <div className="flex min-w-0 items-center gap-2">
                <label htmlFor="agent-discovery" className="w-24 shrink-0 text-muted-foreground">
                  Tool Discovery
                </label>
                <select
                  id="agent-discovery"
                  value={String(draft.toolDiscoveryMode ?? "direct")}
                  onChange={(e) => setDraft({ ...draft, toolDiscoveryMode: e.target.value })}
                  className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs outline-none"
                >
                  <option value="direct">Direct</option>
                  <option value="smart">Smart</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <label htmlFor="agent-tool-timeout" className="w-24 shrink-0 text-muted-foreground">
                  Tool Timeout (s)
                </label>
                <input
                  id="agent-tool-timeout"
                  type="number"
                  min={10}
                  max={600}
                  value={Number(draft.toolTimeoutSec ?? 60)}
                  onChange={(e) => {
                    const v = parseInt(e.target.value, 10);
                    setDraft({
                      ...draft,
                      toolTimeoutSec: Number.isNaN(v) ? 60 : Math.min(600, Math.max(10, v)),
                    });
                  }}
                  className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none"
                />
              </div>

              <div className="flex min-w-0 items-center gap-2">
                <label htmlFor="agent-steps" className="w-24 shrink-0 text-muted-foreground">
                  Max Steps
                </label>
                <input
                  id="agent-steps"
                  type="number"
                  min={1}
                  max={200}
                  value={Number(draft.maxSteps ?? 30)}
                  onChange={(e) => {
                    const v = parseInt(e.target.value, 10);
                    setDraft({
                      ...draft,
                      maxSteps: Number.isNaN(v) ? 30 : Math.min(200, Math.max(1, v)),
                    });
                  }}
                  className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none"
                />
              </div>
            </div>
          </Section>

          <AgentToolTabs
            allowedTools={selectedAllowedTools}
            allowWrites={Boolean(draft.allowWrites)}
            mcpServers={mcpList}
            selectedMcp={selectedMcp}
            toolGroups={toolGroupList}
            selectedToolGroups={selectedGroups}
            skills={skillList}
            selectedSkills={selectedSkills}
            kbs={kbList}
            selectedKbs={selectedKbs}
            sshHosts={sshHostList}
            selectedSshHosts={selectedSshHosts}
            dataSources={dataSourceList}
            selectedDataSources={selectedDataSources}
            onToggleBuiltinTool={toggleBuiltinTool}
            onToggleMcp={(id) => toggleArrayField("mcpServers", id)}
            onToggleToolGroup={(id) => toggleArrayField("toolGroups", id)}
            onToggleSkill={(id) => toggleArrayField("skills", id)}
            onToggleKb={(id) => toggleArrayField("kbs", id)}
            onToggleSshHost={(id) => toggleArrayField("sshHosts", id)}
            onToggleDataSource={(id) => toggleArrayField("dataSources", id)}
          />
        </div>

        {/* RIGHT COLUMN — System Prompt & Prompt Preview */}
        <div className="flex min-h-0 flex-col lg:overflow-hidden">
          <div className="flex shrink-0 items-center gap-4 border-b border-border/60 bg-muted/25 px-4 py-2 text-xs font-semibold uppercase tracking-wider">
            <button
              type="button"
              onClick={() => setRightTab("prompt")}
              className={`transition-colors ${
                rightTab === "prompt"
                  ? "text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              System Prompt
            </button>
            {!isNew && (
              <button
                type="button"
                onClick={() => {
                  setRightTab("preview");
                  setPreviewRefreshKey((k) => k + 1);
                }}
                className={`transition-colors ${
                  rightTab === "preview"
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Prompt Preview
              </button>
            )}
          </div>
          {rightTab === "preview" && !isNew ? (
            <PromptPreview key={previewRefreshKey} agentId={agentId} isDirty={dirty} />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col p-4">
              <textarea
                value={String(draft.systemPrompt ?? "")}
                onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })}
                placeholder="Define this agent's role, constraints, and workflow instructions…"
                className="min-h-[320px] flex-1 resize-none overflow-y-auto rounded-md border border-input bg-background p-3 font-mono text-xs leading-relaxed outline-none focus:border-indigo-400 lg:min-h-0"
              />
            </div>
          )}
        </div>
      </div>

      <DeleteConfirmDialog
        open={deleteOpen}
        title="Delete agent"
        description={
          <>
            Permanently delete <strong>{String(draft.name ?? agentId)}</strong>? This cannot be
            undone.
          </>
        }
        deleting={deleting}
        onCancel={() => setDeleteOpen(false)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </main>
  );
}
