import type {
  McpSkillDto,
  McpSkillFileReadDto,
  McpSkillListingDto,
  SkillImportResultDto,
} from "@nango/shared";
import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  Download,
  FileWarning,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
} from "lucide-react";
import { api } from "../../lib/api";
import { useWorkbenchStore } from "../../store/workbench";
import { SkillFileTree } from "../skills/SkillFileTree";

interface McpSkillsTabProps {
  serverId: string;
}

export function McpSkillsTab({ serverId }: McpSkillsTabProps) {
  const refreshWorkspace = useWorkbenchStore((s) => s.refreshWorkspace);
  const [listing, setListing] = useState<McpSkillListingDto | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedSkillUri, setSelectedSkillUri] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState("SKILL.md");
  const [fileResult, setFileResult] = useState<McpSkillFileReadDto | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);

  const [installing, setInstalling] = useState(false);
  const [installedId, setInstalledId] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<SkillImportResultDto | null>(null);

  const selectedSkill: McpSkillDto | null =
    listing?.skills.find((s) => s.uri === selectedSkillUri) ?? listing?.skills[0] ?? null;

  const activeKey = selectedSkill ? `${selectedSkill.uri}::${selectedPath}` : null;
  const fileLoading = Boolean(activeKey && loadedKey !== activeKey);

  const loadFile = useCallback(
    async (skillUri: string, relPath: string, signal?: { cancelled: boolean }) => {
      try {
        const res = await api.readMcpSkillFile(serverId, skillUri, relPath);
        if (signal?.cancelled) return;
        setFileError(null);
        setFileResult(res);
        setLoadedKey(`${skillUri}::${relPath}`);
      } catch (err) {
        if (signal?.cancelled) return;
        setFileResult(null);
        setFileError(err instanceof Error ? err.message : "Failed to read skill file");
        setLoadedKey(`${skillUri}::${relPath}`);
      }
    },
    [serverId],
  );

  const loadListing = useCallback(
    async (signal?: { cancelled: boolean }) => {
      try {
        const res = await api.listMcpSkills(serverId);
        if (signal?.cancelled) return;
        setListError(null);
        setListing(res);
        const first = res.skills[0];
        if (first) {
          setSelectedSkillUri(first.uri);
          setSelectedPath("SKILL.md");
          void loadFile(first.uri, "SKILL.md", signal);
        }
      } catch (err) {
        if (signal?.cancelled) return;
        setListError(err instanceof Error ? err.message : "Failed to list MCP skills");
      }
    },
    [serverId, loadFile],
  );

  useEffect(() => {
    let cancelled = false;
    api
      .listMcpSkills(serverId)
      .then((res) => {
        if (cancelled) return;
        setListError(null);
        setListing(res);
        const first = res.skills[0];
        if (!first) return;
        setSelectedSkillUri(first.uri);
        setSelectedPath("SKILL.md");
        return api.readMcpSkillFile(serverId, first.uri, "SKILL.md").then((fileRes) => {
          if (cancelled) return;
          setFileError(null);
          setFileResult(fileRes);
          setLoadedKey(`${first.uri}::SKILL.md`);
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setListError(err instanceof Error ? err.message : "Failed to list MCP skills");
      });
    return () => {
      cancelled = true;
    };
  }, [serverId]);

  function handleSelectSkill(uri: string) {
    setSelectedSkillUri(uri);
    setSelectedPath("SKILL.md");
    setInstalledId(null);
    setInstallError(null);
    setConflict(null);
    void loadFile(uri, "SKILL.md");
  }

  function handleSelectFile(relPath: string) {
    if (!selectedSkill) return;
    setSelectedPath(relPath);
    void loadFile(selectedSkill.uri, relPath);
  }

  async function handleInstall() {
    if (!selectedSkill) return;
    setInstalling(true);
    setInstallError(null);
    setInstalledId(null);
    try {
      const res = await api.installMcpSkill(serverId, selectedSkill.uri, "ask");
      if (res.conflicts.length > 0 && res.stagingId) {
        setConflict(res);
        return;
      }
      await refreshWorkspace();
      setInstalledId(res.imported[0]?.id ?? selectedSkill.name);
    } catch (err) {
      setInstallError(err instanceof Error ? err.message : "Failed to install skill");
    } finally {
      setInstalling(false);
    }
  }

  async function handleResolveConflict(resolution: "overwrite" | "rename" | "skip") {
    if (!conflict?.stagingId) return;
    setInstalling(true);
    setInstallError(null);
    try {
      const res = await api.commitSkillImport(conflict.stagingId, resolution);
      setConflict(null);
      if (res.imported.length > 0) {
        await refreshWorkspace();
        setInstalledId(res.imported[0]?.id ?? null);
      }
    } catch (err) {
      setInstallError(err instanceof Error ? err.message : "Failed to complete install");
    } finally {
      setInstalling(false);
    }
  }

  if (!listing && !listError) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>Loading MCP skills…</span>
      </div>
    );
  }

  if (listError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-xs">
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-destructive">
          {listError}
        </div>
        <button
          type="button"
          onClick={() => void loadListing()}
          className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 hover:bg-accent"
        >
          <RefreshCw className="h-3.5 w-3.5" /> Retry
        </button>
      </div>
    );
  }

  if (!listing || listing.skills.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
        <span>No valid skills published by this server.</span>
        {listing && listing.invalid.length > 0 && (
          <div className="mt-2 max-w-lg rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-left text-amber-400">
            <div className="font-medium">
              {listing.invalid.length} invalid skill entry(s) rejected by verification:
            </div>
            <ul className="mt-1 space-y-1 font-mono text-[11px]">
              {listing.invalid.map((inv) => (
                <li key={`${inv.index}:${inv.uri ?? ""}`}>
                  #{inv.index} {inv.uri ?? "(no uri)"}: {inv.reason}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left column (1:4): Skill switcher + reusable readOnly SkillFileTree */}
      <div className="flex min-w-[200px] flex-[1] flex-col overflow-hidden">
        <div className="flex items-center gap-1.5 border-b border-r border-border bg-panel/40 px-2.5 py-2">
          <select
            value={selectedSkill?.uri ?? ""}
            onChange={(e) => handleSelectSkill(e.target.value)}
            className="min-w-0 flex-1 rounded border border-input bg-background px-2 py-1 text-xs font-medium outline-none"
          >
            {listing.skills.map((s) => (
              <option key={s.uri} value={s.uri}>
                {s.name} (v{s.version})
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => void loadListing()}
            title="Refresh skills"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-hidden">
          <SkillFileTree
            files={selectedSkill?.files.map((f) => f.path) ?? []}
            selected={selectedPath}
            onSelect={handleSelectFile}
            readOnly
          />
        </div>

        {listing.invalid.length > 0 && (
          <div className="border-r border-t border-amber-500/30 bg-amber-500/10 p-2 text-[11px] text-amber-400">
            <div className="flex items-center gap-1 font-medium">
              <AlertTriangle className="h-3 w-3 flex-shrink-0" />
              <span>{listing.invalid.length} invalid entry(s)</span>
            </div>
            <ul className="mt-1 max-h-20 space-y-0.5 overflow-y-auto font-mono text-[10px]">
              {listing.invalid.map((inv) => (
                <li key={`${inv.index}:${inv.uri ?? ""}`} className="truncate" title={inv.reason}>
                  #{inv.index}: {inv.reason}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {/* Right column (4:1): Verified read-only viewer + Install to Workspace */}
      <div className="flex min-w-0 flex-[4] flex-col overflow-hidden">
        <div className="flex h-10 flex-shrink-0 items-center justify-between gap-3 border-b border-border px-4">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-mono text-xs font-medium text-foreground">
              {selectedPath}
            </span>
            {fileResult?.ok && fileResult.verified && (
              <span
                title="Verified size, SHA-256 digest, and frontmatter"
                className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400"
              >
                <ShieldCheck className="h-3 w-3" /> Verified
              </span>
            )}
            {fileResult?.ok && !fileResult.verified && (
              <span
                title="Dynamic skill: size and digest checks skipped"
                className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
              >
                <ShieldQuestion className="h-3 w-3" /> Dynamic
              </span>
            )}
            {fileResult && !fileResult.ok && (
              <span className="inline-flex items-center gap-1 rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
                <ShieldAlert className="h-3 w-3" /> Failed ({fileResult.reason})
              </span>
            )}
          </div>

          <div className="flex flex-shrink-0 items-center gap-2">
            {installedId && (
              <span className="inline-flex items-center gap-1 text-xs text-emerald-400">
                <Check className="h-3.5 w-3.5" /> Installed ({installedId})
              </span>
            )}
            <button
              type="button"
              disabled={!selectedSkill || installing}
              onClick={() => void handleInstall()}
              className="flex items-center gap-1.5 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
            >
              {installing ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Download className="h-3 w-3" />
              )}
              <span>Install to Workspace</span>
            </button>
          </div>
        </div>

        {conflict && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2 text-xs">
            <span className="text-amber-400">
              Skill <span className="font-mono font-medium">{conflict.conflicts[0]?.id}</span>{" "}
              already exists locally.
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={installing}
                onClick={() => void handleResolveConflict("skip")}
                className="rounded border border-border px-2 py-1 hover:bg-accent"
              >
                Skip
              </button>
              <button
                type="button"
                disabled={installing}
                onClick={() => void handleResolveConflict("rename")}
                className="rounded border border-border px-2 py-1 hover:bg-accent"
              >
                Keep Both
              </button>
              <button
                type="button"
                disabled={installing}
                onClick={() => void handleResolveConflict("overwrite")}
                className="rounded bg-amber-500 px-2.5 py-1 font-medium text-black hover:bg-amber-400"
              >
                Overwrite
              </button>
            </div>
          </div>
        )}

        {installError && (
          <div className="border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-xs text-destructive">
            {installError}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-auto p-4">
          {fileLoading ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Verifying {selectedPath}…</span>
            </div>
          ) : fileError ? (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-xs text-destructive">
              {fileError}
            </div>
          ) : fileResult && !fileResult.ok ? (
            <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-xs text-destructive">
              <div className="flex items-center gap-1.5 font-semibold">
                <ShieldAlert className="h-4 w-4" />
                <span>Integrity Verification Failed ({fileResult.reason})</span>
              </div>
              <p>{fileResult.message}</p>
              {fileResult.differences.length > 0 && (
                <ul className="mt-2 list-disc space-y-0.5 pl-4 font-mono text-[11px]">
                  {fileResult.differences.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>
              )}
            </div>
          ) : fileResult?.ok && fileResult.encoding === "base64" ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 rounded-lg border border-border bg-card p-6 text-center text-xs text-muted-foreground">
              <FileWarning className="h-6 w-6" />
              <div className="font-medium text-foreground">
                Binary file ({fileResult.size} bytes)
              </div>
              <p>Verified binary asset; click Install to Workspace to save locally.</p>
            </div>
          ) : fileResult?.ok ? (
            <pre className="whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-3 font-mono text-xs leading-relaxed">
              {fileResult.content}
            </pre>
          ) : null}
        </div>
      </div>
    </div>
  );
}
