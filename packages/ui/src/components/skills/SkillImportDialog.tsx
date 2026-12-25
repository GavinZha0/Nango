import { useRef, useState } from "react";
import { AlertTriangle, FolderOpen, GitBranch, Loader2, Terminal, X } from "lucide-react";
import { api, type SkillImportResultDto } from "../../lib/api";

interface SkillImportDialogProps {
  onClose: () => void;
  onImported: (firstSkillId?: string) => Promise<void>;
}

type ImportTab = "local" | "github" | "npx";

interface PreparedFile {
  path: string;
  content: string;
  encoding: "utf8" | "base64";
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function isBinaryBuffer(buf: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buf, 0, Math.min(buf.byteLength, 8192));
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

export function SkillImportDialog({ onClose, onImported }: SkillImportDialogProps) {
  const [tab, setTab] = useState<ImportTab>("local");
  const [localFiles, setLocalFiles] = useState<PreparedFile[]>([]);
  const [githubUrl, setGithubUrl] = useState("");
  const [npxCommand, setNpxCommand] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingConflict, setPendingConflict] = useState<SkillImportResultDto | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const detectedSkillCount = localFiles.filter(
    (f) => f.path === "SKILL.md" || f.path.endsWith("/SKILL.md"),
  ).length;

  async function handleFolderPicked(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    setError(null);
    const prepared: PreparedFile[] = [];
    for (const file of Array.from(fileList)) {
      const rel = (
        (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
      ).replace(/\\/g, "/");
      if (
        rel.includes("/.git/") ||
        rel.includes("/node_modules/") ||
        rel.endsWith("/.DS_Store") ||
        file.size > 2 * 1024 * 1024
      ) {
        continue;
      }
      const buf = await file.arrayBuffer();
      if (isBinaryBuffer(buf)) {
        prepared.push({ path: rel, content: arrayBufferToBase64(buf), encoding: "base64" });
      } else {
        prepared.push({ path: rel, content: new TextDecoder().decode(buf), encoding: "utf8" });
      }
    }
    setLocalFiles(prepared);
  }

  async function handleResult(result: SkillImportResultDto) {
    if (result.conflicts.length > 0 && result.stagingId) {
      setPendingConflict(result);
      return;
    }
    await onImported(result.imported[0]?.id);
    onClose();
  }

  async function handleImport() {
    setBusy(true);
    setError(null);
    try {
      if (tab === "local") {
        if (localFiles.length === 0) {
          setError("Select a local skill folder first.");
          return;
        }
        await handleResult(await api.importSkillsLocal(localFiles, "ask"));
      } else if (tab === "github") {
        if (!githubUrl.trim()) {
          setError("Enter a GitHub repository or subfolder URL.");
          return;
        }
        await handleResult(await api.importSkillsGitHub(githubUrl.trim(), "ask"));
      } else {
        if (!npxCommand.trim()) {
          setError("Enter an `npx skills add ...` command.");
          return;
        }
        await handleResult(await api.importSkillsNpx(npxCommand.trim(), "ask"));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Import failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleResolveConflict(resolution: "overwrite" | "rename" | "skip") {
    if (!pendingConflict?.stagingId) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.commitSkillImport(pendingConflict.stagingId, resolution);
      await onImported(result.imported[0]?.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to complete import");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-lg rounded-xl border border-border bg-background shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <h2 className="text-sm font-semibold">
            {pendingConflict ? "Skill Name Conflict" : "Import Skills"}
          </h2>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4 text-xs">
          {error && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
              {error}
            </div>
          )}

          {pendingConflict ? (
            <div className="space-y-3">
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-amber-400">
                <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
                <div>
                  <div className="font-medium">
                    {pendingConflict.conflicts.length} skill(s) already exist locally
                  </div>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    Choose how to handle existing skills before finishing the import.
                  </p>
                </div>
              </div>

              <ul className="max-h-40 space-y-1.5 overflow-y-auto rounded-lg border border-border bg-card p-2.5">
                {pendingConflict.conflicts.map((c) => (
                  <li key={c.id} className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono font-medium">{c.id}</span>
                    <span className="text-[11px] text-muted-foreground">
                      v{c.existingVersion ?? "?"} → v{c.incomingVersion ?? "?"}
                    </span>
                  </li>
                ))}
              </ul>

              <div className="flex flex-wrap justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleResolveConflict("skip")}
                  className="rounded-md border border-border px-3 py-1.5 hover:bg-accent disabled:opacity-40"
                >
                  Skip Conflicts
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleResolveConflict("rename")}
                  className="rounded-md border border-border px-3 py-1.5 hover:bg-accent disabled:opacity-40"
                >
                  Keep Both (Rename)
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleResolveConflict("overwrite")}
                  className="rounded-md bg-amber-500 px-3 py-1.5 font-medium text-black hover:bg-amber-400 disabled:opacity-40"
                >
                  {busy ? "Importing…" : "Overwrite"}
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-3 rounded-lg border border-border p-0.5">
                {(
                  [
                    { id: "local", label: "Local Folder", icon: FolderOpen },
                    { id: "github", label: "GitHub URL", icon: GitBranch },
                    { id: "npx", label: "npx skills add", icon: Terminal },
                  ] as const
                ).map(({ id, label, icon: Icon }) => (
                  <button
                    key={id}
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setTab(id);
                      setError(null);
                    }}
                    className={`flex items-center justify-center gap-1.5 rounded-md py-1.5 font-medium transition ${
                      tab === id
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    <span>{label}</span>
                  </button>
                ))}
              </div>

              {tab === "local" && (
                <div className="space-y-2.5">
                  <input
                    ref={folderInputRef}
                    type="file"
                    multiple
                    webkitdirectory=""
                    onChange={(e) => void handleFolderPicked(e.target.files)}
                    className="hidden"
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => folderInputRef.current?.click()}
                    className="flex w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-card/50 px-4 py-7 text-center hover:border-primary/60 hover:bg-accent/30"
                  >
                    <FolderOpen className="h-6 w-6 text-muted-foreground" />
                    <span className="font-medium text-foreground">
                      {localFiles.length > 0
                        ? `${localFiles.length} files selected (${detectedSkillCount} skill${detectedSkillCount === 1 ? "" : "s"} found)`
                        : "Choose a skill folder (or parent folder containing multiple skills)"}
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      Must contain SKILL.md; .git and node_modules are skipped automatically
                    </span>
                  </button>
                </div>
              )}

              {tab === "github" && (
                <label className="block space-y-1.5">
                  <span className="text-muted-foreground">GitHub URL or owner/repo</span>
                  <input
                    autoFocus
                    value={githubUrl}
                    onChange={(e) => setGithubUrl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !busy) void handleImport();
                    }}
                    placeholder="https://github.com/vercel-labs/agent-skills/tree/main/skills/..."
                    className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs outline-none focus:border-primary/60"
                  />
                  <p className="text-[11px] text-muted-foreground">
                    Downloads directly via GitHub API without requiring local Git.
                  </p>
                </label>
              )}

              {tab === "npx" && (
                <label className="block space-y-1.5">
                  <span className="text-muted-foreground">Install command</span>
                  <input
                    autoFocus
                    value={npxCommand}
                    onChange={(e) => setNpxCommand(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !busy) void handleImport();
                    }}
                    placeholder="npx skills add vercel-labs/agent-skills --skill vercel-react-best-practices"
                    className="w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs outline-none focus:border-primary/60"
                  />
                  <p className="text-[11px] text-muted-foreground">
                    Runs inside an isolated temporary directory and copies discovered skills into
                    ~/Nango/space/skills/.
                  </p>
                </label>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={onClose}
                  className="rounded-md border border-border px-3 py-1.5 hover:bg-accent disabled:opacity-40"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleImport()}
                  className="flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-1.5 font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                >
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{busy ? "Importing…" : "Import"}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
