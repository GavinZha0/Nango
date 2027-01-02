import { useCallback, useEffect, useMemo, useState } from "react";
import type { ArtifactDetailDto, ArtifactShareDto, ArtifactSummaryDto } from "@nango/shared";
import {
  ChevronDown,
  ChevronRight,
  Fan,
  Folder,
  FolderOpen,
  RefreshCw,
  Search,
  Share2,
  Trash2,
} from "lucide-react";
import { api } from "../../lib/api";
import { useWorkbenchStore } from "../../store/workbench";
import { BlockList } from "../canvas/BlockList";
import { CanvasKindIcon } from "../canvas/CanvasCard";
import { DeleteConfirmDialog } from "../DeleteConfirmDialog";
import { ShareArtifactDialog } from "./ShareArtifactDialog";

export function ArtifactsView() {
  const { selectedId, selectItem } = useWorkbenchStore();
  const [items, setItems] = useState<ArtifactSummaryDto[]>([]);
  const [search, setSearch] = useState("");
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const [loadingList, setLoadingList] = useState(true);
  const [detail, setDetail] = useState<ArtifactDetailDto | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | undefined>(undefined);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ArtifactSummaryDto | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [sharingEnabled, setSharingEnabled] = useState(false);
  const [shares, setShares] = useState<ArtifactShareDto[]>([]);
  const [shareOpen, setShareOpen] = useState(false);

  const loadList = useCallback(async () => {
    setLoadingList(true);
    try {
      const res = await api.listArtifacts();
      setItems(res.items);
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void api
      .listArtifacts()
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

  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    void api
      .getArtifact(selectedId, selectedVersion)
      .then((res) => {
        if (active) setDetail(res);
      })
      .catch(() => {
        if (active) setDetail(null);
      })
      .finally(() => {
        if (active) setLoadingDetail(false);
      });
    return () => {
      active = false;
    };
  }, [selectedId, selectedVersion]);

  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    void api
      .listArtifactShares(selectedId)
      .then((res) => {
        if (!active) return;
        setSharingEnabled(res.enabled);
        setShares(res.items);
      })
      .catch(() => {
        if (!active) return;
        setSharingEnabled(false);
        setShares([]);
      });
    return () => {
      active = false;
    };
  }, [selectedId]);

  const activeDetail = selectedId && detail?.manifest.id === selectedId ? detail : null;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (it) =>
        it.title.toLowerCase().includes(q) ||
        it.folder.toLowerCase().includes(q) ||
        it.kind.toLowerCase().includes(q),
    );
  }, [items, search]);

  const grouped = useMemo(() => {
    const map = new Map<string, ArtifactSummaryDto[]>();
    for (const it of filtered) {
      const list = map.get(it.folder) ?? [];
      list.push(it);
      map.set(it.folder, list);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [filtered]);

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deleteArtifact(deleteTarget.id);
      setItems((prev) => prev.filter((it) => it.id !== deleteTarget.id));
      if (selectedId === deleteTarget.id) {
        selectItem(null);
        setDetail(null);
      }
      setDeleteTarget(null);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <main className="flex min-h-0 flex-1 overflow-hidden">
      <aside className="flex w-64 shrink-0 flex-col border-r border-border bg-background">
        <div className="flex h-11 items-center justify-between border-b border-border px-3">
          <div className="flex items-center gap-2">
            <Fan className="h-4 w-4 text-muted-foreground" />
            <h2 className="text-xs font-semibold text-foreground">Artifacts</h2>
            <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              {items.length}
            </span>
          </div>
          <button
            type="button"
            onClick={() => void loadList()}
            title="Refresh"
            aria-label="Refresh artifacts"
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
              placeholder="Search artifacts…"
              className="h-7 w-full rounded-md border border-input bg-background pl-7 pr-2 text-xs outline-none focus:border-ring"
            />
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {loadingList ? (
            <div className="py-6 text-center text-xs text-muted-foreground">Loading…</div>
          ) : grouped.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">
              No saved artifacts yet.
            </div>
          ) : (
            <div className="space-y-2">
              {grouped.map(([folder, folderItems]) => {
                const isExpanded = Boolean(search.trim()) || expandedFolders.has(folder);
                return (
                  <div key={folder} className="space-y-0.5">
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() =>
                        setExpandedFolders((prev) => {
                          const next = new Set(prev);
                          if (next.has(folder)) next.delete(folder);
                          else next.add(folder);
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
                      <span className="min-w-0 flex-1 truncate">{folder}</span>
                      <span className="shrink-0 font-mono text-[10px]">{folderItems.length}</span>
                    </button>
                    {isExpanded && (
                      <div className="space-y-0.5 pl-3">
                        {folderItems.map((it) => {
                          const active = selectedId === it.id;
                          return (
                            <button
                              key={it.id}
                              type="button"
                              onClick={() => {
                                setSelectedVersion(undefined);
                                setLoadingDetail(true);
                                selectItem(it.id);
                              }}
                              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition ${
                                active
                                  ? "bg-accent font-medium text-foreground"
                                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                              }`}
                            >
                              <CanvasKindIcon
                                kinds={it.kind === "report" ? ["markdown", "code"] : [it.kind]}
                                className="h-3.5 w-3.5 shrink-0"
                              />
                              <span className="min-w-0 flex-1 truncate">{it.title}</span>
                              {it.latestVersion > 1 && (
                                <span className="shrink-0 rounded bg-muted px-1 font-mono text-[10px]">
                                  v{it.latestVersion}
                                </span>
                              )}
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
            <Fan className="h-6 w-6 text-muted-foreground" />
            <p className="text-xs text-muted-foreground">
              Select an artifact from the left to inspect its saved snapshot.
            </p>
          </div>
        ) : loadingDetail ? (
          <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
            Loading snapshot…
          </div>
        ) : !activeDetail ? (
          <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
            Artifact not found.
          </div>
        ) : (
          <>
            <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
              <div className="flex min-w-0 items-center gap-2">
                <h3 className="truncate text-sm font-semibold text-foreground">
                  {activeDetail.snapshot.title}
                </h3>
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {activeDetail.manifest.folder}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <select
                  aria-label="Artifact version"
                  value={activeDetail.snapshot.version}
                  onChange={(e) => {
                    setLoadingDetail(true);
                    setSelectedVersion(Number(e.target.value));
                  }}
                  className="h-7 rounded-md border border-input bg-background px-2 font-mono text-xs outline-none"
                >
                  {[...activeDetail.manifest.versions]
                    .sort((a, b) => b.version - a.version)
                    .map((v) => (
                      <option key={v.version} value={v.version}>
                        v{v.version}
                      </option>
                    ))}
                </select>

                {sharingEnabled && (
                  <button
                    type="button"
                    onClick={() => setShareOpen(true)}
                    title="Share"
                    aria-label="Share artifact"
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
                  >
                    <Share2 className="h-3.5 w-3.5" />
                    <span>Share</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    const summary = items.find((i) => i.id === activeDetail.manifest.id);
                    if (summary) setDeleteTarget(summary);
                  }}
                  title="Delete"
                  aria-label="Delete artifact"
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs text-muted-foreground transition hover:border-destructive/50 hover:text-destructive"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Delete</span>
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-auto p-4">
              <BlockList
                blocks={activeDetail.snapshot.blocks}
                surface="viewer"
                mode="snapshot"
                itemId={activeDetail.manifest.id}
                title={activeDetail.snapshot.title}
              />
            </div>
          </>
        )}
      </section>

      {shareOpen && activeDetail && (
        <ShareArtifactDialog
          artifactId={activeDetail.manifest.id}
          title={activeDetail.snapshot.title}
          version={activeDetail.snapshot.version}
          shares={shares}
          onClose={() => setShareOpen(false)}
          onSharesChanged={setShares}
        />
      )}

      <DeleteConfirmDialog
        open={deleteTarget !== null}
        title="Delete Artifact"
        description={
          <>
            Delete <strong className="text-foreground">{deleteTarget?.title}</strong> and all saved
            versions? This cannot be undone.
          </>
        }
        deleting={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </main>
  );
}
