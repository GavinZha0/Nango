"use client";

/**
 * SkillsPanel — full skill management panel in the left sidebar.
 *
 * One flat, name-sorted list of every skill the session can see. The
 * toolbar (+ / Import / Refresh) shares the header row to save vertical
 * space.
 */

import {
  RefreshCw,
  Plus,
  FolderUp,
  Globe,
  Lock,
  ToggleLeft,
  ToggleRight,
} from "lucide-react";
import {
  type ReactNode,
  useRef,
  useState,
  useMemo,
} from "react";
import { useRouter, usePathname } from "next/navigation";
import { toast } from "sonner";
import useSWR from "swr";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { useResourcePermissions } from "@/hooks/useResourcePermissions";
import { collectFolderFiles } from "@/lib/folder-import/collect";
import { classifyImportPath } from "@/lib/skills/import-policy";

/** Shared so the editor route can invalidate the panel's list cache. */
export const SKILLS_LIST_KEY = "/api/skills";

const fetcher = (url: string) =>
  fetch(url).then((res) => {
    if (!res.ok) throw new Error("Failed to load skills");
    return res.json();
  });

// Types

interface SkillRow {
  id: string;
  path: string;
  name: string;
  description: string | null;
  /** Free-form origin label (e.g. "anthropic", "skills.sh"); "" = unlabeled. */
  source: string;
  enabled: boolean;
  visibility: "private" | "public" | string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

// Skill row

interface SkillRowProps {
  row: SkillRow;
  /** True when the current route is /skills/<row.id>. Drives the
   *  selected-row highlight so users see which item the main panel
   *  is showing. Mirrors McpPanel's active row pattern. */
  active: boolean;
  onEdit: (row: SkillRow) => void;
  onToggleEnabled: (row: SkillRow, next: boolean) => void;
  onToggleVisibility: (row: SkillRow, next: "private" | "public") => void;
}

/**
 * One skill in the panel list.
 *
 * Layout matches the AgentPanel BuiltinRow update from the previous
 * sweep: identity (name) is left-aligned and takes flex-1; metadata
 * controls (visibility, enabled toggle) are right-aligned and packed.
 *
 * Delete is intentionally NOT exposed here — destructive actions live
 * inside the editor (next to Save) to keep accidental clicks out of
 * scrolling lists. Same rationale as AgentPanel's BuiltinRow.
 */
function SkillItem({
  row,
  active,
  onEdit,
  onToggleEnabled,
  onToggleVisibility,
}: SkillRowProps): ReactNode {
  const isPublic: boolean = row.visibility === "public";

  const { canEdit, canChangeVisibility } = useResourcePermissions({
    visibility: row.visibility as "private" | "public",
    createdBy: row.createdBy,
  });

  const canToggleEnabled: boolean = canChangeVisibility;
  const canToggleVisibility: boolean = canChangeVisibility;

  return (
    <div
      className={cn(
        "flex flex-col gap-0.5 border-b border-border/70 last:border-0 px-3 py-2 transition-colors",
        active ? "bg-accent" : "hover:bg-muted/30",
        !row.enabled && "opacity-50",
      )}
    >
      <div className="flex items-center gap-2">
        {/* Left cluster: name (click to view/edit) */}
        <div className="flex flex-1 min-w-0 items-center gap-1">
          <button
            type="button"
            onClick={() => onEdit(row)}
            className="cursor-pointer truncate text-left text-base font-medium hover:underline underline-offset-2"
            aria-label={canEdit ? `Edit ${row.name}` : `View ${row.name}`}
          >
            {row.name}
          </button>
        </div>

        {/* Right cluster: visibility + enabled — sit together so all
            of the row's metadata icons live in one spot, matching
            AgentPanel's BuiltinRow layout. */}
        <div className="flex shrink-0 items-center gap-2">
          {canToggleVisibility ? (
            <button
              type="button"
              onClick={() => onToggleVisibility(row, isPublic ? "private" : "public")}
              className="cursor-pointer rounded p-0.5 text-muted-foreground/70 hover:text-foreground"
              aria-label={isPublic ? "Set to private" : "Set to public"}
            >
              {isPublic ? <Globe className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
            </button>
          ) : (
            <span
              className="p-0.5 text-muted-foreground/70"
              aria-label={isPublic ? "Public skill" : "Private skill"}
            >
              {isPublic ? <Globe className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
            </span>
          )}

          {canToggleEnabled ? (
            <button
              type="button"
              onClick={() => onToggleEnabled(row, !row.enabled)}
              className="cursor-pointer rounded p-0.5 hover:text-foreground"
              aria-label={row.enabled ? "Disable skill" : "Enable skill"}
            >
              {row.enabled ? (
                <ToggleRight className="h-3.5 w-3.5 text-emerald-500" />
              ) : (
                <ToggleLeft className="h-3.5 w-3.5 text-muted-foreground/40" />
              )}
            </button>
          ) : (
            <span className="p-0.5">
              {row.enabled ? (
                <ToggleRight className="h-3.5 w-3.5 text-emerald-500" />
              ) : (
                <ToggleLeft className="h-3.5 w-3.5 text-muted-foreground/40" />
              )}
            </span>
          )}
        </div>
      </div>

      {row.description && (
        <p className="line-clamp-2 text-xs text-muted-foreground">
          {row.description}
        </p>
      )}
    </div>
  );
}

// Main component

type PendingImportConflict = (
  | {
      kind: "manifest";
      entries: Array<{ path: string; contentBase64: string }>;
      clientSkipped: string[];
    }
  | {
      kind: "local";
      dirPath: string;
    }
) & {
  existingName: string;
  existingVersion?: string;
  incomingVersion?: string;
  boundAgentCount: number;
  renameValue: string;
  submitting: boolean;
};

function suggestRenamedSkill(baseName: string): string {
  const digits = String(100 + Math.floor(Math.random() * 900));
  const suffix = `_${digits}`;
  const head = baseName.slice(0, 64 - suffix.length).replace(/[_-]+$/, "") || baseName.slice(0, 64 - suffix.length);
  return `${head}${suffix}`;
}

export function SkillsPanel(): ReactNode {
  const router = useRouter();
  const pathname = usePathname();

  // Active row id: derived from /skills/<id>. `new` is a sentinel
  // (the create page); skipping it keeps the highlight off when
  // the user is mid-creation.
  const skillsMatch = pathname.match(/^\/skills\/([^/]+)/);
  const activeSkillId =
    skillsMatch && skillsMatch[1] !== "new" ? skillsMatch[1] : null;

  const [importing, setImporting] = useState<boolean>(false);
  const [pendingConflict, setPendingConflict] = useState<PendingImportConflict | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);

  // CONTRACT: the SWR cache is the only source of truth for this list. The
  // panel stays mounted across /skills and /skills/<id>, so writers outside
  // it (the editor route's save/delete) must mutate SKILLS_LIST_KEY.
  const {
    data: skills = [],
    isLoading: loading,
    isValidating,
    mutate,
  } = useSWR<SkillRow[]>(SKILLS_LIST_KEY, fetcher, { revalidateOnFocus: false });

  // One flat, name-sorted list: the source column is a user label, not a
  // taxonomy.
  const sortedSkills: SkillRow[] = useMemo(() => {
    const cmp = (a: SkillRow, b: SkillRow) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
    return [...skills].sort(cmp);
  }, [skills]);

  // Mutations
  async function patchSkill(
    row: SkillRow,
    patch: Partial<SkillRow>,
  ): Promise<void> {
    void mutate(
      (prev) =>
        (prev ?? []).map((s) => (s.id === row.id ? { ...s, ...patch } : s)),
      { revalidate: false },
    );
    try {
      const res = await fetch(`/api/skills/${row.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch {
      // Revert by pulling the server's truth back into the cache.
      void mutate();
    }
  }

  function handleToggleEnabled(row: SkillRow, enabled: boolean): Promise<void> {
    return patchSkill(row, { enabled });
  }

  function handleToggleVisibility(
    row: SkillRow,
    visibility: "private" | "public",
  ): Promise<void> {
    return patchSkill(row, { visibility });
  }

  async function handleImportResponse(
    res: Response,
    clientSkipped: string[],
    conflictSource:
      | {
          kind: "manifest";
          entries: Array<{ path: string; contentBase64: string }>;
          clientSkipped: string[];
        }
      | { kind: "local"; dirPath: string },
    hasExplicitStrategy: boolean,
  ): Promise<boolean> {
    if (res.status === 409 && !hasExplicitStrategy) {
      const body = (await res.json().catch(() => ({}))) as {
        details?: {
          existingName?: string;
          existingVersion?: string;
          incomingVersion?: string;
          boundAgentCount?: number;
        };
      };
      const existingName = body.details?.existingName ?? "skill";
      setPendingConflict({
        ...conflictSource,
        existingName,
        existingVersion: body.details?.existingVersion,
        incomingVersion: body.details?.incomingVersion,
        boundAgentCount: body.details?.boundAgentCount ?? 0,
        renameValue: suggestRenamedSkill(existingName),
        submitting: false,
      });
      return false;
    }

    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      toast.error("Import failed", {
        description: body.message ?? `Import failed (${res.status})`,
        duration: 10_000,
      });
      return false;
    }

    const created = (await res.json()) as {
      id: string;
      name?: string;
      filesImported?: number;
      skipped?: string[];
      overwritten?: boolean;
    };
    const allSkipped = [...clientSkipped, ...(created.skipped ?? [])];
    if (allSkipped.length > 0) {
      const preview = allSkipped.slice(0, 3).join(", ");
      toast.warning(
        `Imported ${created.filesImported ?? 0} file(s); skipped ${allSkipped.length}`,
        {
          description: `${preview}${allSkipped.length > 3 ? "…" : ""}`,
        },
      );
    } else if (created.overwritten) {
      toast.success(`Overwrote skill "${created.name ?? ""}"`, {
        description: "Existing skill ID and agent bindings were preserved.",
      });
    }
    await mutate();
    if (created.overwritten && typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("nango:skill-overwritten", { detail: { id: created.id } }),
      );
    }
    router.push(`/skills/${created.id}`);
    router.refresh();
    return true;
  }

  async function submitSkillImport(
    entries: Array<{ path: string; contentBase64: string }>,
    clientSkipped: string[],
    opts?: { conflictStrategy: "overwrite" | "rename"; customName?: string },
  ): Promise<boolean> {
    const res = await fetch("/api/skills/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        entries,
        ...(opts ? { conflictStrategy: opts.conflictStrategy } : {}),
        ...(opts?.customName ? { customName: opts.customName } : {}),
      }),
    });

    return handleImportResponse(
      res,
      clientSkipped,
      { kind: "manifest", entries, clientSkipped },
      Boolean(opts),
    );
  }

  async function submitLocalSkillImport(
    dirPath: string,
    opts?: { conflictStrategy: "overwrite" | "rename"; customName?: string },
  ): Promise<boolean> {
    const res = await fetch("/api/skills/import-local", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        dirPath,
        ...(opts ? { conflictStrategy: opts.conflictStrategy } : {}),
        ...(opts?.customName ? { customName: opts.customName } : {}),
      }),
    });

    return handleImportResponse(
      res,
      [],
      { kind: "local", dirPath },
      Boolean(opts),
    );
  }

  async function handleImportButtonClick(): Promise<void> {
    const desktopPicker =
      typeof window !== "undefined" ? window.nangoDesktop?.selectFolder : undefined;
    if (typeof desktopPicker !== "function") {
      importInputRef.current?.click();
      return;
    }

    const activeSkill = activeSkillId
      ? skills.find((s) => s.id === activeSkillId)
      : undefined;
    const defaultPath = activeSkill?.source?.trim() || undefined;

    setImporting(true);
    try {
      const dirPath = await desktopPicker({
        title: "Select Skill Folder",
        ...(defaultPath ? { defaultPath } : {}),
      });
      if (!dirPath) return;
      await submitLocalSkillImport(dirPath);
    } catch (err) {
      toast.error("Import failed", {
        description: err instanceof Error ? err.message : "Import failed",
        duration: 10_000,
      });
    } finally {
      setImporting(false);
    }
  }

  async function handleImportFiles(files: File[]): Promise<void> {
    setImporting(true);
    try {
      const collected = await collectFolderFiles(files, {
        admit: classifyImportPath,
        maxFiles: 100,
        maxFileBytes: 256 * 1024,
        maxTotalBytes: 10 * 1024 * 1024,
      });
      if (!collected.ok) {
        toast.error("Import failed", {
          description: collected.message,
          duration: 10_000,
        });
        return;
      }

      await submitSkillImport(collected.entries, collected.skipped);
    } catch (err) {
      toast.error("Import failed", {
        description: err instanceof Error ? err.message : "Import failed",
        duration: 10_000,
      });
    } finally {
      setImporting(false);
      if (importInputRef.current) importInputRef.current.value = "";
    }
  }

  async function handleResolveConflict(strategy: "overwrite" | "rename"): Promise<void> {
    if (!pendingConflict || pendingConflict.submitting) return;
    setPendingConflict((prev) => (prev ? { ...prev, submitting: true } : null));
    try {
      const conflictOpts = {
        conflictStrategy: strategy,
        ...(strategy === "rename" && pendingConflict.renameValue.trim()
          ? { customName: pendingConflict.renameValue.trim() }
          : {}),
      };
      const ok =
        pendingConflict.kind === "local"
          ? await submitLocalSkillImport(pendingConflict.dirPath, conflictOpts)
          : await submitSkillImport(
              pendingConflict.entries,
              pendingConflict.clientSkipped,
              conflictOpts,
            );
      if (ok) {
        setPendingConflict(null);
      } else {
        setPendingConflict((prev) => (prev ? { ...prev, submitting: false } : null));
      }
    } catch (err) {
      toast.error("Import failed", {
        description: err instanceof Error ? err.message : "Import failed",
        duration: 10_000,
      });
      setPendingConflict((prev) => (prev ? { ...prev, submitting: false } : null));
    }
  }

  // Render
  return (
    <div className="flex h-full flex-col">
      {/* Header — panel identity + global actions on a single row. */}
      <div className="flex items-center border-b bg-muted/40 px-3 py-1.5">
        <span className="text-sm font-medium">Skills</span>
        <span className="ml-1.5 rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
          {skills.length}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            onClick={() => router.push("/skills/new")}
            aria-label="New skill"
          >
            <Plus className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            onClick={() => void handleImportButtonClick()}
            disabled={importing}
            aria-label="Import skill folder"
          >
            <FolderUp className={cn("h-3.5 w-3.5", importing && "animate-pulse")} />
          </Button>
          <input
            ref={importInputRef}
            type="file"
            multiple
            className="hidden"
            {...({ webkitdirectory: "" } as object)}
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              if (files.length > 0) void handleImportFiles(files);
            }}
          />
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6"
            onClick={() => void mutate()}
            disabled={isValidating}
            aria-label="Refresh skills"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", isValidating && "animate-spin")} />
          </Button>
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        {loading ? (
          <div className="p-6 text-center text-xs text-muted-foreground">Loading…</div>
        ) : sortedSkills.length === 0 ? (
          <div className="px-4 py-3 text-xs text-muted-foreground">
            No skills yet.{" "}
            <button
              type="button"
              className="cursor-pointer underline underline-offset-2 hover:text-foreground"
              onClick={() => router.push("/skills/new")}
            >
              Create one
            </button>{" "}
            or import a skill folder.
          </div>
        ) : (
          sortedSkills.map((row) => (
            <SkillItem
              key={row.id}
              row={row}
              active={row.id === activeSkillId}
              onEdit={(r) => router.push(`/skills/${r.id}`)}
              onToggleEnabled={handleToggleEnabled}
              onToggleVisibility={handleToggleVisibility}
            />
          ))
        )}
      </ScrollArea>

      <Dialog
        open={pendingConflict !== null}
        onOpenChange={(open) => {
          if (!open && !pendingConflict?.submitting) setPendingConflict(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Skill already exists</DialogTitle>
            <DialogDescription>
              Skill named: {" "}
              <span className="font-mono font-medium text-foreground">
                {pendingConflict?.existingName}
              </span>{" "}
            </DialogDescription>
          </DialogHeader>

          {(pendingConflict?.existingVersion || pendingConflict?.incomingVersion) && (() => {
            return (
              <div className="space-y-1.5 rounded-md border bg-muted/40 px-3 py-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="text-muted-foreground">Current:</span>
                    <span className="font-mono font-medium text-foreground">
                      {pendingConflict.existingVersion ?? "—"}
                    </span>
                  </div>
                  <span className="text-muted-foreground">→</span>
                  <div className="flex items-center gap-1.5">
                    <span className="text-muted-foreground">Incoming:</span>
                    <span className="font-mono font-medium text-foreground">
                      {pendingConflict.incomingVersion ?? "—"}
                    </span>
                  </div>
                </div>
              </div>
            );
          })()}

          <div className="space-y-2 py-2">
            <Label htmlFor="skill-import-rename">New name (if renaming)</Label>
            <Input
              id="skill-import-rename"
              value={pendingConflict?.renameValue ?? ""}
              disabled={pendingConflict?.submitting}
              onChange={(e) =>
                setPendingConflict((prev) =>
                  prev ? { ...prev, renameValue: e.target.value } : null,
                )
              }
              placeholder="my-skill_123"
            />
          </div>

          <DialogFooter className="gap-2 sm:justify-end">
            <Button
              type="button"
              variant="outline"
              disabled={pendingConflict?.submitting}
              onClick={() => setPendingConflict(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={pendingConflict?.submitting || !pendingConflict?.renameValue.trim()}
              onClick={() => void handleResolveConflict("rename")}
            >
              Rename &amp; Import
            </Button>
            <Button
              type="button"
              disabled={pendingConflict?.submitting}
              onClick={() => void handleResolveConflict("overwrite")}
            >
              Overwrite
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
