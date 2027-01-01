import { useCallback, useEffect, useState } from "react";
import type { MemoryFileDto } from "@nango/shared";
import { Brain, RefreshCw, Save, UserRound } from "lucide-react";
import { api } from "../lib/api";
import { useWorkbenchStore } from "../store/workbench";

interface MemoryEditorCardProps {
  title: string;
  description: string;
  fallbackPath: string;
  placeholder: string;
  mem: MemoryFileDto | null;
  draft: string;
  loading: boolean;
  saving: boolean;
  onChange: (next: string) => void;
  onSave: () => void;
}

function MemoryEditorCard({
  title,
  description,
  fallbackPath,
  placeholder,
  mem,
  draft,
  loading,
  saving,
  onChange,
  onSave,
}: MemoryEditorCardProps) {
  const dirty = mem !== null && draft !== mem.content;
  const over = mem !== null && draft.length > mem.budget;

  return (
    <section className="flex min-h-[320px] flex-1 flex-col rounded-lg border border-border bg-card">
      <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <Brain className="h-4 w-4 text-indigo-400" />
          <div>
            <h2 className="text-sm font-semibold leading-tight">{title}</h2>
            <p className="font-mono text-[11px] text-muted-foreground">
              {mem?.relPath ?? fallbackPath}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {mem && (
            <span
              className={`font-mono text-[11px] ${
                over ? "text-destructive" : "text-muted-foreground"
              }`}
            >
              {draft.length} / {mem.budget}
            </span>
          )}
          <button
            type="button"
            disabled={!dirty || over || saving}
            onClick={onSave}
            className="flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            <Save className="h-3.5 w-3.5" />
            <span>Save</span>
          </button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2 p-4">
        <p className="text-xs text-muted-foreground">{description}</p>
        {loading && !mem ? (
          <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
            Loading…
          </div>
        ) : (
          <textarea
            aria-label={title}
            value={draft}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            className="min-h-[220px] w-full flex-1 resize-none rounded-md border border-input bg-background p-3 font-mono text-xs leading-relaxed outline-none focus:border-ring"
          />
        )}
      </div>
    </section>
  );
}

export function ProfileView() {
  const currentUser = useWorkbenchStore((s) => s.currentUser);

  const [userMem, setUserMem] = useState<MemoryFileDto | null>(null);
  const [sharedMem, setSharedMem] = useState<MemoryFileDto | null>(null);
  const [userDraft, setUserDraft] = useState("");
  const [sharedDraft, setSharedDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<"user" | "memory" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refreshMemory = useCallback(async () => {
    setError(null);
    setLoading(true);
    try {
      const data = await api.getMemory();
      setUserMem(data.user);
      setSharedMem(data.shared);
      setUserDraft(data.user.content);
      setSharedDraft(data.shared.content);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load memory");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    api
      .getMemory()
      .then((data) => {
        if (!active) return;
        setUserMem(data.user);
        setSharedMem(data.shared);
        setUserDraft(data.user.content);
        setSharedDraft(data.shared.content);
        setError(null);
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : "Failed to load memory");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleSaveMemory(target: "user" | "memory") {
    setError(null);
    setSaving(target);
    try {
      const content = target === "user" ? userDraft : sharedDraft;
      const { item } = await api.saveMemory(target, content);
      if (target === "user") {
        setUserMem(item);
        setUserDraft(item.content);
      } else {
        setSharedMem(item);
        setSharedDraft(item.content);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save memory");
    } finally {
      setSaving(null);
    }
  }

  const initial = currentUser?.displayName?.[0]?.toUpperCase() ?? "U";

  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-y-auto p-6">
      <div className="flex min-h-0 w-full flex-1 flex-col gap-6">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-border pb-3">
          <div className="flex items-center gap-2.5">
            <UserRound className="h-5 w-5 text-indigo-400" />
            <h1 className="text-lg font-semibold leading-tight">User Profile</h1>
          </div>

          <button
            type="button"
            onClick={() => void refreshMemory()}
            className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Refresh</span>
          </button>
        </div>

        {error && (
          <div className="shrink-0 rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
            {error}
          </div>
        )}

        {/* Basic Info */}
        <section className="shrink-0 rounded-lg border border-border bg-card">
          <div className="flex items-center gap-3 border-b border-border px-4 py-3">
            <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full bg-indigo-500/15 text-sm font-semibold text-indigo-400">
              {initial}
            </span>
            <div>
              <h2 className="text-sm font-semibold leading-tight">
                {currentUser?.displayName ?? "—"}
              </h2>
              <p className="text-xs text-muted-foreground">Account information</p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-3">
            <div>
              <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                Name
              </div>
              <div className="mt-1 text-xs font-medium text-foreground">
                {currentUser?.displayName ?? "—"}
              </div>
            </div>
            <div>
              <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                Email
              </div>
              <div className="mt-1 font-mono text-xs text-foreground">
                {currentUser?.email ?? "—"}
              </div>
            </div>
            <div>
              <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                Role
              </div>
              <div className="mt-1">
                <span className="inline-flex rounded bg-indigo-500/15 px-2 py-0.5 text-[11px] font-medium text-indigo-400">
                  {currentUser?.role === "admin" ? "Admin" : "Member"}
                </span>
              </div>
            </div>
          </div>
        </section>

        {/* Personal Memory (USER.md) & Shared Workspace Memory (MEMORY.md) */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-5 lg:grid-cols-2">
          <MemoryEditorCard
            title="Memory Profile"
            description="Personal preferences, habits, and background injected at session start so your assistant adapts to how you work."
            fallbackPath="users/USER.md"
            placeholder="- Preferred language: concise Chinese&#10;- Default stack: TypeScript, Node 26"
            mem={userMem}
            draft={userDraft}
            loading={loading}
            saving={saving === "user"}
            onChange={setUserDraft}
            onSave={() => void handleSaveMemory("user")}
          />
          <MemoryEditorCard
            title="Shared Memory"
            description="Durable workspace lessons, conventions, and verified patterns shared across agents at session start."
            fallbackPath="MEMORY.md"
            placeholder="- Project conventions, recurring gotchas, and verified patterns…"
            mem={sharedMem}
            draft={sharedDraft}
            loading={loading}
            saving={saving === "memory"}
            onChange={setSharedDraft}
            onSave={() => void handleSaveMemory("memory")}
          />
        </div>
      </div>
    </main>
  );
}
