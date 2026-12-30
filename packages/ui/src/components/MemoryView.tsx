import type { MemoryFileDto } from "@nango/shared";
// File-first Cross-Session Memory editor (USER.md per-user profile & shared MEMORY.md).
import { useEffect, useState } from "react";
import { Brain, RefreshCw, Save } from "lucide-react";
import { api } from "../lib/api";

export function MemoryView() {
  const [userMem, setUserMem] = useState<MemoryFileDto | null>(null);
  const [sharedMem, setSharedMem] = useState<MemoryFileDto | null>(null);
  const [userDraft, setUserDraft] = useState("");
  const [sharedDraft, setSharedDraft] = useState("");
  const [saving, setSaving] = useState<"user" | "memory" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    setError(null);
    try {
      const data = await api.getMemory();
      setUserMem(data.user);
      setSharedMem(data.shared);
      setUserDraft(data.user.content);
      setSharedDraft(data.shared.content);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load memory");
    }
  }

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
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Failed to load memory");
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleSave(target: "user" | "memory") {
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

  if (!userMem || !sharedMem) {
    return <main className="flex-1 p-6 text-xs text-muted-foreground">Loading memory…</main>;
  }

  const userDirty = userDraft !== userMem.content;
  const sharedDirty = sharedDraft !== sharedMem.content;
  const userOver = userDraft.length > userMem.budget;
  const sharedOver = sharedDraft.length > sharedMem.budget;

  return (
    <main className="flex min-h-0 flex-1 flex-col overflow-hidden p-6">
      <div className="flex min-h-0 w-full flex-1 flex-col gap-5">
        <div className="flex shrink-0 items-center justify-between border-b border-border pb-3">
          <div className="flex items-center gap-2.5">
            <Brain className="h-5 w-5 text-indigo-400" />
            <div>
              <h1 className="text-lg font-semibold leading-tight">Memory</h1>
              <p className="text-xs text-muted-foreground">
                File-first cross-session Markdown memory injected as a frozen snapshot at session
                start.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void refresh()}
            className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Refresh</span>
          </button>
        </div>

        {error && (
          <div className="shrink-0 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        <div className="grid min-h-0 flex-1 grid-cols-1 gap-5 lg:grid-cols-2">
          {/* Personal Memory (USER.md) */}
          <section className="flex min-h-0 flex-col rounded-lg border border-border bg-card">
            <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold">Personal Profile</h2>
                <p className="font-mono text-[11px] text-muted-foreground">{userMem.relPath}</p>
              </div>
              <div className="flex items-center gap-2">
                <span
                  className={`font-mono text-[11px] ${
                    userOver ? "text-destructive" : "text-muted-foreground"
                  }`}
                >
                  {userDraft.length} / {userMem.budget}
                </span>
                <button
                  type="button"
                  disabled={!userDirty || userOver || saving === "user"}
                  onClick={() => void handleSave("user")}
                  className="flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>Save</span>
                </button>
              </div>
            </div>
            <div className="flex min-h-0 flex-1 p-4">
              <textarea
                value={userDraft}
                onChange={(e) => setUserDraft(e.target.value)}
                placeholder="- Preferred language: concise Chinese&#10;- Default stack: TypeScript, Node 26, PostgreSQL"
                className="h-full w-full resize-none rounded-md border border-input bg-background p-3 font-mono text-xs leading-relaxed outline-none focus:border-ring"
              />
            </div>
          </section>

          {/* Shared Memory (MEMORY.md) */}
          <section className="flex min-h-0 flex-col rounded-lg border border-border bg-card">
            <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
              <div>
                <h2 className="text-sm font-semibold">Shared Agent Memory</h2>
                <p className="font-mono text-[11px] text-muted-foreground">{sharedMem.relPath}</p>
              </div>
              <div className="flex items-center gap-2">
                <span
                  className={`font-mono text-[11px] ${
                    sharedOver ? "text-destructive" : "text-muted-foreground"
                  }`}
                >
                  {sharedDraft.length} / {sharedMem.budget}
                </span>
                <button
                  type="button"
                  disabled={!sharedDirty || sharedOver || saving === "memory"}
                  onClick={() => void handleSave("memory")}
                  className="flex items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>Save</span>
                </button>
              </div>
            </div>
            <div className="flex min-h-0 flex-1 p-4">
              <textarea
                value={sharedDraft}
                onChange={(e) => setSharedDraft(e.target.value)}
                placeholder="- Project conventions, recurring gotchas, and verified patterns..."
                className="h-full w-full resize-none rounded-md border border-input bg-background p-3 font-mono text-xs leading-relaxed outline-none focus:border-ring"
              />
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
