// Dedicated two-column Built-in Agent Editor with co-editing, tool bindings, and CRUD actions.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { PublicCredentialRecord } from "@nango/shared";
import {
  ChevronDown,
  ChevronRight,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
} from "lucide-react";
import { api } from "../../lib/api";
import { sanitizeDraft, useCoeditingStore } from "../../store/coediting";
import { useWorkbenchStore } from "../../store/workbench";

interface BuiltinAgentEditorProps {
  agentId: string;
  baseline: Record<string, unknown>;
  isNew?: boolean;
  onStartChat?: (agentId: string) => void;
}

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;

const AGENT_FIELDS = [
  "name",
  "group",
  "role",
  "description",
  "strategy",
  "credentialId",
  "provider",
  "model",
  "temperature",
  "maxSteps",
  "approvalMode",
  "allowWrites",
  "toolDiscoveryMode",
  "mcpServers",
  "toolGroups",
  "skills",
  "systemPrompt",
] as const;

function slugifyId(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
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

export function BuiltinAgentEditor({
  agentId,
  baseline,
  isNew = false,
  onStartChat,
}: BuiltinAgentEditorProps) {
  const { workspace, refreshWorkspace, selectItem, setEditorDirty } = useWorkbenchStore();
  const registerEditor = useCoeditingStore((s) => s.registerEditor);
  const unregisterEditor = useCoeditingStore((s) => s.unregisterEditor);
  const setWorkspaceContext = useCoeditingStore((s) => s.setWorkspaceContext);

  const [draft, setDraft] = useState<Record<string, unknown>>(baseline);
  const [customId, setCustomId] = useState(isNew ? "" : agentId);
  const [idTouched, setIdTouched] = useState(!isNew);
  const [llmCreds, setLlmCreds] = useState<PublicCredentialRecord[]>([]);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelHint, setModelHint] = useState<string | null>(null);
  const [aiProposed, setAiProposed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const baselineRef = useRef(baseline);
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

  const existingGroups = useMemo(() => {
    const set = new Set<string>();
    for (const a of workspace?.agents ?? []) {
      const g = a.group?.trim();
      if (g) set.add(g);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [workspace?.agents]);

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
        setModelHint(
          res.models.length > 0 ? `${res.models.length} models loaded` : "No models returned",
        );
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
        resourceId: isNew ? customId.trim() || "__new__" : agentId,
        draft: sanitizeDraft(draft),
      });
    }, 150);
    return () => clearTimeout(timer);
  }, [agentId, customId, draft, isNew, setWorkspaceContext]);

  const dirty = useMemo(() => {
    if (isNew && customId.trim().length > 0) return true;
    for (const key of AGENT_FIELDS) {
      if (JSON.stringify(baseline[key]) !== JSON.stringify(draft[key])) {
        return true;
      }
    }
    return false;
  }, [baseline, customId, draft, isNew]);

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

  const selectedMcp = Array.isArray(draft.mcpServers) ? (draft.mcpServers as string[]) : [];
  const selectedGroups = Array.isArray(draft.toolGroups) ? (draft.toolGroups as string[]) : [];
  const selectedSkills = Array.isArray(draft.skills) ? (draft.skills as string[]) : [];
  const mcpList = workspace?.mcpServers ?? [];
  const toolGroupList = workspace?.toolGroups ?? [];
  const skillList = workspace?.skills ?? [];

  function toggleArrayField(field: "mcpServers" | "toolGroups" | "skills", id: string) {
    const current = Array.isArray(draft[field]) ? (draft[field] as string[]) : [];
    const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
    setDraft({ ...draft, [field]: next });
  }

  async function handleSave() {
    setError(null);
    const targetId = isNew ? customId.trim() : agentId;
    if (!SAFE_ID.test(targetId)) {
      setError("Agent ID must start with a letter/digit and contain only letters, digits, _ or -.");
      return;
    }
    if (isNew && workspace?.agents.some((a) => a.id === targetId)) {
      setError(`Agent '${targetId}' already exists.`);
      return;
    }
    if (!String(draft.credentialId ?? "").trim()) {
      setError("Provider (LLM Credential) is required for an agent.");
      return;
    }
    if (!String(draft.model ?? "").trim()) {
      setError("Model ID is required for an agent.");
      return;
    }

    const payload: Record<string, unknown> = {
      ...draft,
      name: String(draft.name ?? "").trim() || targetId,
      group: String(draft.group ?? "").trim() || undefined,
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

  async function handleDelete() {
    if (isNew || agentId === "supervisor") return;
    if (!window.confirm(`Delete agent '${String(draft.name ?? agentId)}'?`)) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteAgent(agentId);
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
        <div className="min-w-0">
          <h1 className="truncate text-sm font-semibold">
            {isNew ? "New Agent" : String(draft.name ?? agentId)}{" "}
            <span className="font-mono text-[11px] font-normal text-muted-foreground">
              ({isNew ? customId.trim() || "draft" : agentId})
            </span>
          </h1>
          {aiProposed && (
            <p className="mt-0.5 text-[11px] text-amber-400">
              AI proposed draft changes — click Save to persist.
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!isNew && onStartChat && (
            <button
              type="button"
              onClick={() => onStartChat(agentId)}
              title="Start chat with this agent"
              className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-accent"
            >
              <MessageSquare className="h-3.5 w-3.5" /> Chat
            </button>
          )}
          {canDelete && (
            <button
              type="button"
              disabled={deleting}
              onClick={() => void handleDelete()}
              title="Delete agent"
              className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground hover:border-destructive/50 hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
          {dirty && (
            <button
              type="button"
              onClick={() => {
                setDraft(baseline);
                if (isNew) {
                  setCustomId("");
                  setIdTouched(false);
                }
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
        </div>
      </div>

      {error && (
        <div className="mx-4 mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      <div className="flex-1 overflow-y-auto">
        <div className="grid grid-cols-1 lg:grid-cols-2">
          {/* LEFT COLUMN */}
          <div className="border-border/60 lg:border-r">
            <Section title="Basic">
              <div className="flex items-center gap-2 text-xs">
                <label htmlFor="agent-name" className="w-24 shrink-0 text-muted-foreground">
                  Name
                </label>
                <input
                  id="agent-name"
                  value={String(draft.name ?? "")}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    setDraft({ ...draft, name: nextName });
                    if (isNew && !idTouched) {
                      setCustomId(slugifyId(nextName));
                    }
                  }}
                  placeholder="e.g. Data Analyst"
                  className="h-8 flex-1 rounded-md border border-input bg-background px-2.5 text-xs outline-none"
                />
              </div>

              {isNew && (
                <div className="flex items-center gap-2 text-xs">
                  <label htmlFor="agent-id" className="w-24 shrink-0 text-muted-foreground">
                    ID
                  </label>
                  <input
                    id="agent-id"
                    value={customId}
                    onChange={(e) => {
                      setIdTouched(true);
                      setCustomId(e.target.value);
                    }}
                    placeholder="data-analyst"
                    className="h-8 flex-1 rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none"
                  />
                </div>
              )}

              <div className="flex items-center gap-2 text-xs">
                <label htmlFor="agent-group" className="w-24 shrink-0 text-muted-foreground">
                  Group
                </label>
                <input
                  id="agent-group"
                  list="agent-group-suggestions"
                  value={String(draft.group ?? "")}
                  onChange={(e) => setDraft({ ...draft, group: e.target.value })}
                  placeholder="Optional (defaults to Default / System)"
                  className="h-8 flex-1 rounded-md border border-input bg-background px-2.5 text-xs outline-none"
                />
                <datalist id="agent-group-suggestions">
                  {existingGroups.map((g) => (
                    <option key={g} value={g} />
                  ))}
                </datalist>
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
                  <option value="router">router</option>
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
                </label>
                <select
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
                  }}
                  className="h-8 flex-1 rounded-md border border-input bg-background px-2.5 text-xs outline-none"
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
                  </label>
                  <div ref={modelComboRef} className="relative flex flex-1 items-center gap-1.5">
                    <input
                      id="agent-model"
                      autoComplete="off"
                      value={String(draft.model ?? "")}
                      onFocus={() => {
                        if (fetchedModels.length > 0) setModelDropdownOpen(true);
                      }}
                      onChange={(e) => {
                        setDraft({ ...draft, model: e.target.value });
                        if (fetchedModels.length > 0) setModelDropdownOpen(true);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setModelDropdownOpen(false);
                      }}
                      placeholder="e.g. gpt-4o, claude-sonnet-4-5"
                      className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none focus:border-indigo-400"
                    />
                    <button
                      type="button"
                      disabled={!selectedCredRef || loadingModels}
                      onClick={() => void loadModelsForCred(selectedCredRef)}
                      title="Fetch available models from credential"
                      className="flex h-8 shrink-0 items-center gap-1 rounded-md border border-border px-2.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${loadingModels ? "animate-spin" : ""}`} />
                      <span>Fetch</span>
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

              <div className="flex items-center gap-2 text-xs">
                <label htmlFor="agent-temp" className="w-24 shrink-0 text-muted-foreground">
                  Temperature
                </label>
                <input
                  id="agent-temp"
                  type="number"
                  min={0}
                  max={2}
                  step={0.1}
                  value={Number(draft.temperature ?? 0.3)}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    setDraft({
                      ...draft,
                      temperature: Number.isNaN(v) ? 0.3 : Math.min(2, Math.max(0, v)),
                    });
                  }}
                  className="h-8 w-24 rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none"
                />
                <label htmlFor="agent-steps" className="shrink-0 pl-2 text-muted-foreground">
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
                  className="h-8 w-24 rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none"
                />
              </div>

              <div className="flex items-center gap-2 text-xs">
                <label htmlFor="agent-approval" className="w-24 shrink-0 text-muted-foreground">
                  Tool Approval
                </label>
                <select
                  id="agent-approval"
                  value={String(draft.approvalMode ?? "auto")}
                  onChange={(e) => setDraft({ ...draft, approvalMode: e.target.value })}
                  className="h-8 flex-1 rounded-md border border-input bg-background px-2.5 text-xs outline-none"
                >
                  <option value="auto">Auto (ask for sensitive/write tools)</option>
                  <option value="never">Never (autonomous execution)</option>
                </select>
              </div>

              <div className="flex items-center gap-2 text-xs">
                <label htmlFor="agent-discovery" className="w-24 shrink-0 text-muted-foreground">
                  Tool Discovery
                </label>
                <select
                  id="agent-discovery"
                  value={String(draft.toolDiscoveryMode ?? "direct")}
                  onChange={(e) => setDraft({ ...draft, toolDiscoveryMode: e.target.value })}
                  className="h-8 flex-1 rounded-md border border-input bg-background px-2.5 text-xs outline-none"
                >
                  <option value="direct">Direct (mount all bound tools)</option>
                  <option value="smart">Smart (discover tools on demand)</option>
                </select>
              </div>

              <div className="flex items-center gap-2 text-xs">
                <span className="w-24 shrink-0" />
                <label className="inline-flex cursor-pointer items-center gap-2 text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={Boolean(draft.allowWrites)}
                    onChange={(e) => setDraft({ ...draft, allowWrites: e.target.checked })}
                  />
                  <span>Allow interactive write tools</span>
                </label>
              </div>
            </Section>

            <Section
              title="MCP Servers"
              count={{ selected: selectedMcp.length, total: mcpList.length }}
            >
              {mcpList.length === 0 ? (
                <p className="text-xs text-muted-foreground">No MCP servers configured yet.</p>
              ) : (
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {mcpList.map((m) => (
                    <label
                      key={m.id}
                      className="flex cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-accent/40"
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={selectedMcp.includes(m.id)}
                        onChange={() => toggleArrayField("mcpServers", m.id)}
                      />
                      <div className="min-w-0">
                        <div className="truncate font-medium">{m.id}</div>
                        <div className="truncate font-mono text-[11px] text-muted-foreground">
                          {m.transport}
                        </div>
                      </div>
                    </label>
                  ))}
                </div>
              )}
            </Section>

            <Section
              title="Tool Groups"
              count={{ selected: selectedGroups.length, total: toolGroupList.length }}
              defaultOpen={toolGroupList.length > 0}
            >
              {toolGroupList.length === 0 ? (
                <p className="text-xs text-muted-foreground">No MCP tool groups configured yet.</p>
              ) : (
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {toolGroupList.map((g) => (
                    <label
                      key={g.id}
                      className="flex cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-accent/40"
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={selectedGroups.includes(g.id)}
                        onChange={() => toggleArrayField("toolGroups", g.id)}
                      />
                      <div className="min-w-0">
                        <div className="truncate font-medium">{g.id}</div>
                        {g.description && (
                          <div className="truncate text-[11px] text-muted-foreground">
                            {g.description}
                          </div>
                        )}
                      </div>
                    </label>
                  ))}
                </div>
              )}
            </Section>

            <Section
              title="Skills"
              count={{ selected: selectedSkills.length, total: skillList.length }}
            >
              {skillList.length === 0 ? (
                <p className="text-xs text-muted-foreground">No skills configured yet.</p>
              ) : (
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {skillList.map((s) => (
                    <label
                      key={s.id}
                      className="flex cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-accent/40"
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={selectedSkills.includes(s.id)}
                        onChange={() => toggleArrayField("skills", s.id)}
                      />
                      <div className="min-w-0">
                        <div className="truncate font-medium">{s.name}</div>
                        {s.description && (
                          <div className="truncate text-[11px] text-muted-foreground">
                            {s.description}
                          </div>
                        )}
                      </div>
                    </label>
                  ))}
                </div>
              )}
            </Section>
          </div>

          {/* RIGHT COLUMN — Sticky System Prompt */}
          <div className="flex flex-col lg:sticky lg:top-0 lg:h-[calc(100vh-8rem)]">
            <div className="border-b border-border/60 bg-muted/25 px-4 py-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              System Prompt
            </div>
            <div className="flex flex-1 flex-col p-4">
              <textarea
                value={String(draft.systemPrompt ?? "")}
                onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })}
                placeholder="Define this agent's role, constraints, and workflow instructions…"
                className="min-h-[320px] flex-1 resize-none rounded-md border border-input bg-background p-3 font-mono text-xs leading-relaxed outline-none focus:border-indigo-400"
              />
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
