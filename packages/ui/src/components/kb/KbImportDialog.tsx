import { useRef, useState } from "react";
import { AlertTriangle, FolderOpen, GitBranch, Loader2, X } from "lucide-react";
import { api, type KbImportResultDto } from "../../lib/api";

interface KbImportDialogProps {
  onClose: () => void;
  onImported: (kbId?: string) => Promise<void>;
}

type ImportTab = "local" | "github";

interface PreparedFile {
  path: string;
  content: string;
  encoding: "utf8" | "base64";
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

function isBinaryBuffer(buf: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buf, 0, Math.min(buf.byteLength, 8192));
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

export function KbImportDialog({ onClose, onImported }: KbImportDialogProps) {
  const [tab, setTab] = useState<ImportTab>("local");
  const [localFiles, setLocalFiles] = useState<PreparedFile[]>([]);
  const [githubUrl, setGithubUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingConflict, setPendingConflict] = useState<KbImportResultDto | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const hasRootIndex = localFiles.some((f) => {
    const segs = f.path.split("/");
    return f.path === "INDEX.md" || (segs.length === 2 && segs[1] === "INDEX.md");
  });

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
        file.size > 10 * 1024 * 1024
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

  async function handleResult(result: KbImportResultDto) {
    if (result.conflict && result.stagingId) {
      setPendingConflict(result);
      return;
    }
    await onImported(result.imported?.id);
    onClose();
  }

  async function handleImport() {
    setBusy(true);
    setError(null);
    try {
      if (tab === "local") {
        if (localFiles.length === 0) {
          setError("Select a local knowledge base folder first.");
          return;
        }
        await handleResult(await api.importKbLocal(localFiles, "ask"));
      } else {
        if (!githubUrl.trim()) {
          setError("Enter a GitHub URL.");
          return;
        }
        await handleResult(await api.importKbGitHub(githubUrl.trim(), "ask"));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Import failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleResolveConflict(resolution: "overwrite" | "rename") {
    if (!pendingConflict?.stagingId) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.commitKbImport(pendingConflict.stagingId, resolution);
      await onImported(result.imported?.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to complete import");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-lg rounded-xl border border-border bg-background shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold">Import Knowledge Base</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-4 text-xs">
          {pendingConflict?.conflict ? (
            <div className="space-y-3">
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-amber-400">
                <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
                <div>
                  <div className="font-medium">Knowledge base already exists locally</div>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    Choose whether to overwrite the existing copy or keep both as{" "}
                    <span className="font-mono">{pendingConflict.conflict.id}-2</span>.
                  </p>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card p-2.5">
                <span className="truncate font-mono font-medium">
                  {pendingConflict.conflict.id}
                </span>
                <span className="text-[11px] text-muted-foreground">
                  v{pendingConflict.conflict.existingVersion ?? "?"} → v
                  {pendingConflict.conflict.incomingVersion ?? "?"}
                </span>
              </div>

              <div className="flex flex-wrap justify-end gap-2 pt-1">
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
              <div className="grid grid-cols-2 rounded-lg border border-border p-0.5">
                {(
                  [
                    { id: "local", label: "Local Folder", icon: FolderOpen },
                    { id: "github", label: "GitHub URL", icon: GitBranch },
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
                        ? `${localFiles.length} files selected (${hasRootIndex ? "INDEX.md found" : "missing root INDEX.md"})`
                        : "Choose a knowledge base folder"}
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      Must contain INDEX.md; .git and node_modules are skipped automatically.
                    </span>
                  </button>
                </div>
              )}

              {tab === "github" && (
                <div className="space-y-2">
                  <label className="block text-muted-foreground">
                    GitHub URL
                    <span className="ml-0.5 text-destructive">*</span>
                  </label>
                  <input
                    value={githubUrl}
                    onChange={(e) => setGithubUrl(e.target.value)}
                    placeholder="https://github.com/owner/repo/tree/main/kb/architecture"
                    className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none focus:border-primary/60"
                  />
                  <p className="text-[11px] text-muted-foreground">
                    Target root must contain <span className="font-mono">INDEX.md</span>.
                  </p>
                </div>
              )}

              {error && (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
                  {error}
                </div>
              )}

              <div className="flex justify-end gap-2 border-t border-border pt-3">
                <button
                  type="button"
                  disabled={busy}
                  onClick={onClose}
                  className="rounded-md border border-border px-3 py-1.5 hover:bg-accent"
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
