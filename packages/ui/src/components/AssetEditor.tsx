// Co-editable Agent / Skill / MCP editor with real field Diff preview & amber Save write barrier.
import { useEffect, useMemo, useRef, useState } from "react";
import { RotateCcw, Save } from "lucide-react";
import { api } from "../lib/api";
import { sanitizeDraft, useCoeditingStore, type EditableResourceType } from "../store/coediting";
import { useWorkbenchStore } from "../store/workbench";

interface AssetEditorProps {
  resourceType: EditableResourceType;
  resourceId: string;
  baseline: Record<string, unknown>;
}

const ALLOWED_FIELDS: Record<EditableResourceType, readonly string[]> = {
  agent: [
    "name",
    "description",
    "strategy",
    "model",
    "provider",
    "credentialId",
    "allowWrites",
    "systemPrompt",
  ],
  skill: ["name", "description", "version", "body"],
  kb: ["name", "description", "version", "content"],
  mcp: ["transport", "command", "args", "url", "group", "credentialRef", "enabled"],
};

export function AssetEditor({ resourceType, resourceId, baseline }: AssetEditorProps) {
  const { refreshWorkspace } = useWorkbenchStore();
  const registerEditor = useCoeditingStore((s) => s.registerEditor);
  const unregisterEditor = useCoeditingStore((s) => s.unregisterEditor);
  const setWorkspaceContext = useCoeditingStore((s) => s.setWorkspaceContext);

  const [draft, setDraft] = useState<Record<string, unknown>>(baseline);
  const [aiProposed, setAiProposed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const baselineRef = useRef(baseline);

  useEffect(() => {
    baselineRef.current = baseline;
  }, [baseline]);

  // Register on Editor Stack so AI's propose_page_edit / discard_page_edit target this editor.
  useEffect(() => {
    const instanceId = `${resourceType}:${resourceId}`;
    const allowed = new Set(ALLOWED_FIELDS[resourceType]);
    registerEditor({
      instanceId,
      resourceType,
      resourceId,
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
  }, [resourceType, resourceId, registerEditor, unregisterEditor]);

  // 150ms debounced read-only workspaceContext snapshot for right-panel chatbot.
  useEffect(() => {
    const timer = setTimeout(() => {
      setWorkspaceContext({
        view: `${resourceType}-editor`,
        resourceType,
        resourceId,
        draft: sanitizeDraft(draft),
      });
    }, 150);
    return () => clearTimeout(timer);
  }, [resourceType, resourceId, draft, setWorkspaceContext]);

  const diffs = useMemo(() => {
    const out: Array<{ key: string; before: unknown; after: unknown }> = [];
    for (const key of ALLOWED_FIELDS[resourceType]) {
      const a = baseline[key];
      const b = draft[key];
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        out.push({ key, before: a, after: b });
      }
    }
    return out;
  }, [baseline, draft, resourceType]);

  const dirty = diffs.length > 0;

  async function handleSave() {
    setSaving(true);
    setError(null);
    try {
      if (resourceType === "agent") {
        await api.saveAgent(resourceId, draft);
      } else if (resourceType === "skill") {
        await api.saveSkill(resourceId, draft);
      } else {
        await api.saveMcpServer(resourceId, draft);
      }
      setAiProposed(false);
      await refreshWorkspace();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save asset");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="flex-1 overflow-y-auto p-6">
      <div className="mx-auto max-w-3xl space-y-4">
        <div className="flex items-center justify-between border-b border-border pb-3">
          <div>
            <h1 className="text-lg font-semibold">
              {String(draft.name ?? resourceId)}{" "}
              <span className="font-mono text-xs text-muted-foreground">({resourceType})</span>
            </h1>
            {aiProposed && (
              <p className="mt-0.5 text-xs text-amber-400">
                AI proposed draft changes — review diff below and click Save to persist.
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            {dirty && (
              <button
                type="button"
                onClick={() => {
                  setDraft(baseline);
                  setAiProposed(false);
                }}
                className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-accent"
              >
                <RotateCcw className="h-3.5 w-3.5" /> Discard
              </button>
            )}
            <button
              type="button"
              disabled={!dirty || saving}
              onClick={() => void handleSave()}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition disabled:opacity-40 ${
                dirty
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
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        {dirty && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
            <div className="font-semibold text-amber-400">Pending Changes ({diffs.length})</div>
            <ul className="mt-1.5 space-y-1 font-mono text-[11px]">
              {diffs.map((d) => (
                <li key={d.key}>
                  <span className="text-foreground">{d.key}</span>:{" "}
                  <span className="text-red-400 line-through">
                    {JSON.stringify(d.before ?? "")}
                  </span>{" "}
                  → <span className="text-emerald-400">{JSON.stringify(d.after ?? "")}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Resource-specific fields */}
        {resourceType === "agent" && (
          <div className="space-y-3 rounded-lg border border-border bg-card p-4 text-xs">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="text-muted-foreground">Name</span>
                <input
                  value={String(draft.name ?? "")}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  className="w-full rounded border border-input bg-background px-2.5 py-1.5 text-sm outline-none"
                />
              </label>
              <label className="space-y-1">
                <span className="text-muted-foreground">Strategy</span>
                <select
                  value={String(draft.strategy ?? "react")}
                  onChange={(e) => setDraft({ ...draft, strategy: e.target.value })}
                  className="w-full rounded border border-input bg-background px-2.5 py-1.5 text-sm outline-none"
                >
                  <option value="react">react</option>
                  <option value="plan_execute">plan_execute</option>
                  <option value="supervisor">supervisor</option>
                  <option value="router">router</option>
                </select>
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-muted-foreground">Description</span>
              <input
                value={String(draft.description ?? "")}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                className="w-full rounded border border-input bg-background px-2.5 py-1.5 text-sm outline-none"
              />
            </label>
            <label className="inline-flex items-center gap-2">
              <input
                type="checkbox"
                checked={Boolean(draft.allowWrites)}
                onChange={(e) => setDraft({ ...draft, allowWrites: e.target.checked })}
              />
              <span>Allow interactive write tools without extra prompt</span>
            </label>
            <label className="block space-y-1">
              <span className="text-muted-foreground">System Prompt</span>
              <textarea
                rows={8}
                value={String(draft.systemPrompt ?? "")}
                onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })}
                className="w-full rounded border border-input bg-background p-2.5 font-mono text-xs outline-none"
              />
            </label>
          </div>
        )}

        {resourceType === "skill" && (
          <div className="space-y-3 rounded-lg border border-border bg-card p-4 text-xs">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="text-muted-foreground">Name</span>
                <input
                  value={String(draft.name ?? "")}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  className="w-full rounded border border-input bg-background px-2.5 py-1.5 text-sm outline-none"
                />
              </label>
              <label className="space-y-1">
                <span className="text-muted-foreground">Version</span>
                <input
                  value={String(draft.version ?? "1.0.0")}
                  onChange={(e) => setDraft({ ...draft, version: e.target.value })}
                  className="w-full rounded border border-input bg-background px-2.5 py-1.5 text-sm outline-none"
                />
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-muted-foreground">Description</span>
              <input
                value={String(draft.description ?? "")}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                className="w-full rounded border border-input bg-background px-2.5 py-1.5 text-sm outline-none"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-muted-foreground">SKILL.md Body</span>
              <textarea
                rows={10}
                value={String(draft.body ?? "")}
                onChange={(e) => setDraft({ ...draft, body: e.target.value })}
                className="w-full rounded border border-input bg-background p-2.5 font-mono text-xs outline-none"
              />
            </label>
          </div>
        )}

        {resourceType === "mcp" && (
          <div className="space-y-3 rounded-lg border border-border bg-card p-4 text-xs">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="text-muted-foreground">Transport</span>
                <select
                  value={String(draft.transport ?? "stdio")}
                  onChange={(e) => setDraft({ ...draft, transport: e.target.value })}
                  className="w-full rounded border border-input bg-background px-2.5 py-1.5 text-sm outline-none"
                >
                  <option value="stdio">stdio</option>
                  <option value="streamable-http">streamable-http</option>
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-muted-foreground">Credential Ref (name or ID)</span>
                <input
                  value={String(draft.credentialRef ?? "")}
                  onChange={(e) =>
                    setDraft({ ...draft, credentialRef: e.target.value || undefined })
                  }
                  className="w-full rounded border border-input bg-background px-2.5 py-1.5 text-sm outline-none"
                />
              </label>
            </div>
            {draft.transport === "streamable-http" ? (
              <label className="block space-y-1">
                <span className="text-muted-foreground">Server URL</span>
                <input
                  value={String(draft.url ?? "")}
                  onChange={(e) => setDraft({ ...draft, url: e.target.value })}
                  className="w-full rounded border border-input bg-background px-2.5 py-1.5 font-mono text-xs outline-none"
                />
              </label>
            ) : (
              <label className="block space-y-1">
                <span className="text-muted-foreground">Command</span>
                <input
                  value={String(draft.command ?? "")}
                  onChange={(e) => setDraft({ ...draft, command: e.target.value })}
                  className="w-full rounded border border-input bg-background px-2.5 py-1.5 font-mono text-xs outline-none"
                />
              </label>
            )}
            <label className="inline-flex items-center gap-2">
              <input
                type="checkbox"
                checked={draft.enabled !== false}
                onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
              />
              <span>Enabled</span>
            </label>
          </div>
        )}
      </div>
    </main>
  );
}
