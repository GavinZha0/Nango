"use client";

/**
 * SkillsPanel — skill management panel in the left sidebar.
 *
 * Exposes `Installed` (flat, name-sorted list of visible skills) and `Market`
 * (curated public GitHub skills with one-click install), mirroring McpPanel.
 */

import {
  Check,
  CloudDownload,
  Download,
  ExternalLink,
  FolderUp,
  Globe,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Search,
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
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { authClient } from "@/lib/auth/client";
import { useResourcePermissions } from "@/hooks/useResourcePermissions";
import { collectFolderFiles } from "@/lib/folder-import/collect";
import { classifyImportPath } from "@/lib/skills/import-policy";
import {
  SKILL_MARKET_CATALOG,
  filterSkillMarketCatalog,
  type SkillMarketItem,
} from "@/lib/skills/market-catalog";
import {
  GitHubImportDialog,
  type GitHubImportOutcome,
  type GitHubSkillCandidate,
} from "./skills/GitHubImportDialog";
import { SkillConflictDialog } from "./skills/SkillConflictDialog";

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

function SkillsTabButton({
  label,
  count,
  active,
  testId,
  onClick,
}: {
  label: string;
  count: number;
  active: boolean;
  testId: string;
  onClick: () => void;
}): ReactNode {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      data-testid={testId}
      onClick={onClick}
      className={cn(
        "flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-sm font-medium border-b-2 transition-colors",
        active
          ? "border-primary text-foreground"
          : "border-transparent text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
      <span
        className={cn(
          "rounded-full px-1.5 py-0.5 text-[10px] leading-none",
          active ? "bg-primary/20 text-foreground" : "bg-muted text-muted-foreground",
        )}
      >
        {count}
      </span>
    </button>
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
  | {
      kind: "market";
      marketId: string;
    }
  | {
      kind: "github";
      input: string;
      selectedPackDir?: string;
      selectedRef?: string;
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

  const [activeTab, setActiveTab] = useState<"installed" | "market">("installed");
  const [marketQuery, setMarketQuery] = useState<string>("");
  const [installingMarketId, setInstallingMarketId] = useState<string | null>(null);
  const [importing, setImporting] = useState<boolean>(false);
  const [githubDialogOpen, setGithubDialogOpen] = useState<boolean>(false);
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

  const session = authClient.useSession();
  const currentUserId = session.data?.user.id ?? null;

  // Match backend per-creator uniqueness so another user's public skill never
  // marks a market entry as already installed for the current user.
  const installedNames = useMemo(() => {
    if (!currentUserId) return new Set<string>();
    return new Set(
      skills
        .filter((s) => s.createdBy === currentUserId)
        .map((s) => s.name.trim().toLowerCase()),
    );
  }, [skills, currentUserId]);

  const filteredMarketItems = useMemo(
    () => filterSkillMarketCatalog(SKILL_MARKET_CATALOG, marketQuery),
    [marketQuery],
  );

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
      | { kind: "local"; dirPath: string }
      | { kind: "market"; marketId: string }
      | {
          kind: "github";
          input: string;
          selectedPackDir?: string;
          selectedRef?: string;
        },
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
      toast.error(conflictSource.kind === "market" ? "Install failed" : "Import failed", {
        description: body.message ?? `Request failed (${res.status})`,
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
    } else if (conflictSource.kind === "market" || conflictSource.kind === "github") {
      toast.success(`Installed skill "${created.name ?? ""}"`);
    }
    await mutate();
    if (created.overwritten && typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("nango:skill-overwritten", { detail: { id: created.id } }),
      );
    }
    if (conflictSource.kind === "market" || conflictSource.kind === "github") {
      setActiveTab("installed");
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

  async function submitMarketSkillInstall(
    marketId: string,
    opts?: { conflictStrategy: "overwrite" | "rename"; customName?: string },
  ): Promise<boolean> {
    const res = await fetch("/api/skills/market/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        marketId,
        ...(opts ? { conflictStrategy: opts.conflictStrategy } : {}),
        ...(opts?.customName ? { customName: opts.customName } : {}),
      }),
    });

    return handleImportResponse(
      res,
      [],
      { kind: "market", marketId },
      Boolean(opts),
    );
  }

  async function submitGitHubSkillImport(
    input: string,
    opts?: {
      selectedPackDir?: string;
      selectedRef?: string;
      conflictStrategy?: "overwrite" | "rename";
      customName?: string;
    },
  ): Promise<GitHubImportOutcome> {
    const res = await fetch("/api/skills/import-github", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        input,
        ...(opts?.selectedPackDir !== undefined
          ? { selectedPackDir: opts.selectedPackDir }
          : {}),
        ...(opts?.selectedRef ? { selectedRef: opts.selectedRef } : {}),
        ...(opts?.conflictStrategy ? { conflictStrategy: opts.conflictStrategy } : {}),
        ...(opts?.customName ? { customName: opts.customName } : {}),
      }),
    });

    if (res.status === 200) {
      const peek = (await res.clone().json().catch(() => null)) as
        | {
            needsSelection?: boolean;
            repo?: string;
            ref?: string;
            candidates?: GitHubSkillCandidate[];
          }
        | null;
      if (peek?.needsSelection && Array.isArray(peek.candidates)) {
        return {
          outcome: "needs-selection",
          repo: peek.repo ?? input,
          ref: peek.ref ?? "HEAD",
          candidates: peek.candidates,
        };
      }
    }

    if (res.status === 409 && !opts?.conflictStrategy) {
      await handleImportResponse(
        res,
        [],
        {
          kind: "github",
          input,
          selectedPackDir: opts?.selectedPackDir,
          selectedRef: opts?.selectedRef,
        },
        false,
      );
      return { outcome: "conflict" };
    }

    if (!res.ok) {
      const body = (await res.clone().json().catch(() => ({}))) as { message?: string };
      const message = body.message ?? `Import failed (${res.status})`;
      if (opts?.conflictStrategy) {
        await handleImportResponse(
          res,
          [],
          {
            kind: "github",
            input,
            selectedPackDir: opts?.selectedPackDir,
            selectedRef: opts?.selectedRef,
          },
          true,
        );
      }
      return { outcome: "error", error: message };
    }

    const ok = await handleImportResponse(
      res,
      [],
      {
        kind: "github",
        input,
        selectedPackDir: opts?.selectedPackDir,
        selectedRef: opts?.selectedRef,
      },
      Boolean(opts?.conflictStrategy),
    );
    return ok ? { outcome: "imported" } : { outcome: "error", error: "Import failed" };
  }

  async function handleInstallFromMarket(item: SkillMarketItem): Promise<void> {
    if (installingMarketId) return;
    setInstallingMarketId(item.id);
    try {
      await submitMarketSkillInstall(item.id);
    } catch (err) {
      toast.error("Install failed", {
        description: err instanceof Error ? err.message : "Install failed",
        duration: 10_000,
      });
    } finally {
      setInstallingMarketId(null);
    }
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
        maxFiles: 200,
        maxFileBytes: 512 * 1024,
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
          : pendingConflict.kind === "market"
            ? await submitMarketSkillInstall(pendingConflict.marketId, conflictOpts)
            : pendingConflict.kind === "github"
              ? (
                  await submitGitHubSkillImport(pendingConflict.input, {
                    selectedPackDir: pendingConflict.selectedPackDir,
                    selectedRef: pendingConflict.selectedRef,
                    ...conflictOpts,
                  })
                ).outcome === "imported"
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
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header — tab strip + global actions on a single row (mirrors McpPanel). */}
      <div
        className="flex items-stretch border-b bg-muted/40 pr-1.5"
        role="tablist"
        aria-label="Skills views"
      >
        <SkillsTabButton
          label="Installed"
          count={skills.length}
          active={activeTab === "installed"}
          testId="skills-tab-installed"
          onClick={() => setActiveTab("installed")}
        />
        <SkillsTabButton
          label="Market"
          count={SKILL_MARKET_CATALOG.length}
          active={activeTab === "market"}
          testId="skills-tab-market"
          onClick={() => setActiveTab("market")}
        />
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground hover:text-foreground"
            onClick={() => router.push("/skills/new")}
            aria-label="New skill"
            title="New skill"
          >
            <Plus className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground hover:text-foreground"
            onClick={() => void handleImportButtonClick()}
            disabled={importing}
            aria-label="Import skill folder"
            title="Import skill folder"
          >
            <FolderUp className={cn("h-3.5 w-3.5", importing && "animate-pulse")} />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-muted-foreground hover:text-foreground"
            onClick={() => setGithubDialogOpen(true)}
            aria-label="Import from GitHub"
            title="Import from GitHub"
            data-testid="import-skill-github-button"
          >
            <CloudDownload className="h-3.5 w-3.5" />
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
            className="h-6 w-6 text-muted-foreground hover:text-foreground"
            onClick={() => void mutate()}
            disabled={isValidating}
            aria-label="Refresh skills"
            title="Refresh skills"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", isValidating && "animate-spin")} />
          </Button>
        </div>
      </div>

      {activeTab === "market" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="border-b px-3 py-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={marketQuery}
                onChange={(e) => setMarketQuery(e.target.value)}
                placeholder="Search skill market…"
                className="h-7 pl-7 text-xs"
                data-testid="skills-market-search"
              />
            </div>
          </div>

          <ScrollArea className="min-h-0 flex-1">
            <div className="divide-y divide-border/40">
              {filteredMarketItems.length === 0 ? (
                <p className="px-4 py-6 text-center text-xs text-muted-foreground">
                  No matching skills found.
                </p>
              ) : (
                filteredMarketItems.map((item) => {
                  const isInstalled = installedNames.has(item.name.trim().toLowerCase());
                  const isInstalling = installingMarketId === item.id;
                  return (
                    <div
                      key={item.id}
                      data-testid={`skills-market-item-${item.id}`}
                      className="flex items-start justify-between gap-2 px-3 py-2.5 hover:bg-muted/30"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            {item.name}
                          </span>
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {item.category}
                          </span>
                          <a
                            href={item.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`View ${item.name} on GitHub`}
                            title="View on GitHub"
                            data-testid={`skills-market-link-${item.id}`}
                            className="shrink-0 text-muted-foreground/70 hover:text-foreground"
                          >
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                          {item.description}
                        </p>
                        {item.setupHint && (
                          <p className="mt-1 line-clamp-2 text-[10px] text-muted-foreground/80">
                            {item.setupHint}
                          </p>
                        )}
                      </div>
                      <span
                        className="shrink-0"
                        title={
                          isInstalling
                            ? "Installing…"
                            : isInstalled
                              ? "Installed — click to update or reinstall"
                              : "Install"
                        }
                      >
                        <Button
                          variant="ghost"
                          size="icon"
                          disabled={installingMarketId !== null}
                          className={cn(
                            "h-6 w-6",
                            isInstalled
                              ? "text-emerald-600 hover:text-emerald-500 dark:text-emerald-400"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                          onClick={() => void handleInstallFromMarket(item)}
                          aria-label={
                            isInstalling
                              ? `Installing ${item.name}`
                              : isInstalled
                                ? `Update or reinstall ${item.name}`
                                : `Install ${item.name}`
                          }
                          data-testid={`skills-market-install-${item.id}`}
                        >
                          {isInstalling ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : isInstalled ? (
                            <Check className="h-3.5 w-3.5" />
                          ) : (
                            <Download className="h-3.5 w-3.5" />
                          )}
                        </Button>
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </ScrollArea>
        </div>
      ) : (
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
              </button>
              , import a folder, or browse the{" "}
              <button
                type="button"
                className="cursor-pointer underline underline-offset-2 hover:text-foreground"
                onClick={() => setActiveTab("market")}
              >
                Market
              </button>
              .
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
      )}

      <GitHubImportDialog
        open={githubDialogOpen}
        onOpenChange={setGithubDialogOpen}
        onSubmit={(input, selected) =>
          submitGitHubSkillImport(
            input,
            selected
              ? { selectedPackDir: selected.packDir, selectedRef: selected.ref }
              : undefined,
          )
        }
      />

      <SkillConflictDialog
        conflict={pendingConflict}
        onRenameChange={(renameValue) =>
          setPendingConflict((prev) => (prev ? { ...prev, renameValue } : null))
        }
        onResolve={(strategy) => void handleResolveConflict(strategy)}
        onClose={() => setPendingConflict(null)}
      />
    </div>
  );
}
