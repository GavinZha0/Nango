import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  CodeflowBlockPayload,
  CodeflowDetailDto,
  CodeflowRunResult,
  CodeflowSummaryDto,
  CodeflowVersionDto,
} from "@nango/shared";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  History,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Trash2,
  Workflow,
} from "lucide-react";
import { api } from "../../lib/api";
import { useCoeditingStore } from "../../store/coediting";
import { useWorkbenchStore } from "../../store/workbench";
import { CodeflowView } from "../canvas/CodeflowView";
import { DeleteConfirmDialog } from "../DeleteConfirmDialog";

function encodeCodeflowKey(group: string, slug: string): string {
  return `${group}/${slug}`;
}

function decodeCodeflowKey(key: string): { group: string; slug: string } | null {
  const idx = key.indexOf("/");
  if (idx <= 0 || idx === key.length - 1) return null;
  return { group: key.slice(0, idx), slug: key.slice(idx + 1) };
}

export function CodeflowsView() {
  const { selectedId, selectItem, navigate, rightOpen, toggleRight } = useWorkbenchStore();
  const setWorkspaceContext = useCoeditingStore((s) => s.setWorkspaceContext);
  const [items, setItems] = useState<CodeflowSummaryDto[]>([]);
  const [search, setSearch] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [loadingList, setLoadingList] = useState(true);
  const [detail, setDetail] = useState<CodeflowDetailDto | null>(null);
  const [versions, setVersions] = useState<CodeflowVersionDto[]>([]);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [lastRun, setLastRun] = useState<CodeflowRunResult | null>(null);
  const [savingArtifact, setSavingArtifact] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<CodeflowSummaryDto | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadList = useCallback(async () => {
    setLoadingList(true);
    try {
      const res = await api.listCodeflows();
      setItems(res.items);
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void api
      .listCodeflows()
      .then((res) => {
        if (active) setItems(res.items);
      })
      .finally(() => {
        if (active) setLoadingList(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const parsedSelected = useMemo(
    () => (selectedId ? decodeCodeflowKey(selectedId) : null),
    [selectedId],
  );

  const loadDetail = useCallback(async (group: string, slug: string) => {
    setLoadingDetail(true);
    try {
      const [d, v] = await Promise.all([
        api.getCodeflow(group, slug),
        api.listCodeflowVersions(group, slug),
      ]);
      setDetail(d);
      setVersions(v.versions);
    } catch {
      setDetail(null);
      setVersions([]);
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    if (!parsedSelected) return;
    let active = true;
    void Promise.all([
      api.getCodeflow(parsedSelected.group, parsedSelected.slug),
      api.listCodeflowVersions(parsedSelected.group, parsedSelected.slug),
    ])
      .then(([d, v]) => {
        if (!active) return;
        setDetail(d);
        setVersions(v.versions);
      })
      .catch(() => {
        if (!active) return;
        setDetail(null);
        setVersions([]);
      })
      .finally(() => {
        if (active) setLoadingDetail(false);
      });
    return () => {
      active = false;
    };
  }, [parsedSelected]);

  const activeDetail =
    parsedSelected &&
    detail &&
    detail.group === parsedSelected.group &&
    detail.slug === parsedSelected.slug
      ? detail
      : null;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (it) =>
        it.title.toLowerCase().includes(q) ||
        it.group.toLowerCase().includes(q) ||
        it.slug.toLowerCase().includes(q),
    );
  }, [items, search]);

  const grouped = useMemo(() => {
    const map = new Map<string, CodeflowSummaryDto[]>();
    for (const it of filtered) {
      const list = map.get(it.group) ?? [];
      list.push(it);
      map.set(it.group, list);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [filtered]);

  async function handleRestore(ver: number) {
    if (!activeDetail) return;
    setRestoring(true);
    try {
      await api.restoreCodeflowVersion(activeDetail.group, activeDetail.slug, ver);
      await Promise.all([loadList(), loadDetail(activeDetail.group, activeDetail.slug)]);
    } finally {
      setRestoring(false);
    }
  }

  async function handleSaveArtifact() {
    if (!activeDetail || !lastRun) return;
    setSavingArtifact(true);
    try {
      const res = await api.saveCodeflowArtifact(activeDetail.group, activeDetail.slug, {
        runId: lastRun.runId,
        title: activeDetail.title,
        folder: activeDetail.group,
      });
      navigate(`/artifacts/${encodeURIComponent(res.artifact.id)}`);
    } finally {
      setSavingArtifact(false);
    }
  }

  function handleEditWithAi() {
    if (!activeDetail) return;
    setWorkspaceContext({
      view: "codeflow",
      resourceType: "codeflow",
      resourceId: encodeCodeflowKey(activeDetail.group, activeDetail.slug),
      summary: `Codeflow "${activeDetail.title}" (${activeDetail.group}/${activeDetail.slug} v${activeDetail.version})`,
      draft: {
        group: activeDetail.group,
        slug: activeDetail.slug,
        version: activeDetail.version,
        hint: `Use create_codeflow({ fromSlug: "${activeDetail.group}/${activeDetail.slug}" }) to edit this codeflow.`,
      },
    });
    if (!rightOpen) toggleRight();
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deleteCodeflow(deleteTarget.group, deleteTarget.slug);
      const targetKey = encodeCodeflowKey(deleteTarget.group, deleteTarget.slug);
      setItems((prev) => prev.filter((it) => encodeCodeflowKey(it.group, it.slug) !== targetKey));
      if (selectedId === targetKey) {
        selectItem(null);
        setDetail(null);
      }
      setDeleteTarget(null);
    } finally {
      setDeleting(false);
    }
  }

  const viewPayload: CodeflowBlockPayload | null = useMemo(() => {
    if (!activeDetail) return null;
    const defaults: Record<string, unknown> = {};
    for (const [k, spec] of Object.entries(activeDetail.meta.inputs ?? {})) {
      if (spec.default !== undefined) defaults[k] = spec.default;
    }
    return {
      draftId: encodeCodeflowKey(activeDetail.group, activeDetail.slug),
      title: activeDetail.title,
      code: activeDetail.code,
      meta: activeDetail.meta,
      inputs: defaults,
      status: "draft",
      publishedGroup: activeDetail.group,
      publishedSlug: activeDetail.slug,
      publishedVersion: activeDetail.version,
    };
  }, [activeDetail]);

  return (
    <main className="flex min-h-0 flex-1 overflow-hidden">
      <aside className="flex w-64 shrink-0 flex-col border-r border-border bg-background">
        <div className="flex h-11 items-center justify-between border-b border-border px-3">
          <div className="flex items-center gap-2">
            <Workflow className="h-4 w-4 text-muted-foreground" />
            <h2 className="text-xs font-semibold text-foreground">Codeflows</h2>
            <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              {items.length}
            </span>
          </div>
          <button
            type="button"
            onClick={() => void loadList()}
            title="Refresh"
            aria-label="Refresh codeflows"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="border-b border-border p-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 text-muted-foreground" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search codeflows…"
              className="h-7 w-full rounded-md border border-input bg-background pl-7 pr-2 text-xs outline-none focus:border-ring"
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {loadingList ? (
            <div className="py-6 text-center text-xs text-muted-foreground">Loading…</div>
          ) : grouped.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">
              No published codeflows yet.
            </div>
          ) : (
            <div className="space-y-2">
              {grouped.map(([group, groupItems]) => {
                const isExpanded = Boolean(search.trim()) || expandedGroups.has(group);
                return (
                  <div key={group} className="space-y-0.5">
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() =>
                        setExpandedGroups((prev) => {
                          const next = new Set(prev);
                          if (next.has(group)) next.delete(group);
                          else next.add(group);
                          return next;
                        })
                      }
                      className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11px] font-medium text-muted-foreground transition hover:bg-accent/50 hover:text-foreground"
                    >
                      {isExpanded ? (
                        <ChevronDown className="h-3 w-3 shrink-0" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0" />
                      )}
                      {isExpanded ? (
                        <FolderOpen className="h-3.5 w-3.5 shrink-0 text-lime-600 dark:text-lime-500" />
                      ) : (
                        <Folder className="h-3.5 w-3.5 shrink-0 text-lime-600 dark:text-lime-500" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{group}</span>
                      <span className="shrink-0 font-mono text-[10px]">{groupItems.length}</span>
                    </button>
                    {isExpanded && (
                      <div className="space-y-0.5 pl-3">
                        {groupItems.map((it) => {
                          const key = encodeCodeflowKey(it.group, it.slug);
                          const active = selectedId === key;
                          return (
                            <button
                              key={key}
                              type="button"
                              onClick={() => {
                                setLastRun(null);
                                setLoadingDetail(true);
                                selectItem(key);
                              }}
                              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition ${
                                active
                                  ? "bg-accent font-medium text-foreground"
                                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                              }`}
                            >
                              <Workflow className="h-3.5 w-3.5 shrink-0" />
                              <span className="min-w-0 flex-1 truncate">{it.title}</span>
                              <span className="shrink-0 rounded bg-muted px-1 font-mono text-[10px]">
                                v{it.version}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </aside>

      <section className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {!selectedId ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <Workflow className="h-6 w-6 text-muted-foreground" />
            <p className="text-xs text-muted-foreground">
              Select a published codeflow from the left to run, inspect, or edit with AI.
            </p>
          </div>
        ) : loadingDetail ? (
          <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
            Loading codeflow…
          </div>
        ) : !activeDetail || !viewPayload ? (
          <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
            Codeflow not found.
          </div>
        ) : (
          <>
            <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
              <div className="flex min-w-0 items-center gap-2">
                <h3 className="truncate text-sm font-semibold text-foreground">
                  {activeDetail.title}
                </h3>
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {activeDetail.group}/{activeDetail.slug}
                </span>
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  v{activeDetail.version}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {versions.length > 0 && (
                  <div className="inline-flex items-center gap-1">
                    <History className="h-3.5 w-3.5 text-muted-foreground" />
                    <select
                      aria-label="Restore previous version"
                      disabled={restoring}
                      defaultValue=""
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (v > 0) void handleRestore(v);
                        e.target.value = "";
                      }}
                      className="h-7 rounded-md border border-input bg-background px-2 font-mono text-xs outline-none"
                    >
                      <option value="" disabled>
                        Restore…
                      </option>
                      {versions.map((v) => (
                        <option key={v.version} value={v.version}>
                          v{v.version}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {lastRun && (
                  <button
                    type="button"
                    disabled={savingArtifact}
                    onClick={() => void handleSaveArtifact()}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-50"
                  >
                    <Save className="h-3.5 w-3.5" />
                    <span>{savingArtifact ? "Saving…" : "Save Artifact"}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleEditWithAi}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>Edit with AI</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    const summary = items.find(
                      (i) => i.group === activeDetail.group && i.slug === activeDetail.slug,
                    );
                    if (summary) setDeleteTarget(summary);
                  }}
                  title="Delete"
                  aria-label="Delete codeflow"
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs text-muted-foreground transition hover:border-destructive/50 hover:text-destructive"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Delete</span>
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-auto p-4">
              <CodeflowView
                key={`${activeDetail.group}/${activeDetail.slug}:${activeDetail.version}`}
                payload={viewPayload}
                surface="viewer"
                mode="live"
                publishedRef={{ group: activeDetail.group, slug: activeDetail.slug }}
                onRunComplete={setLastRun}
              />
            </div>
          </>
        )}
      </section>

      <DeleteConfirmDialog
        open={deleteTarget !== null}
        title="Delete Codeflow"
        description={
          <>
            Delete <strong className="text-foreground">{deleteTarget?.title}</strong> and its
            version history? This cannot be undone.
          </>
        }
        deleting={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </main>
  );
}
