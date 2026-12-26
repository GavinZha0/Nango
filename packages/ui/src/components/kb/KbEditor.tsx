// File-first Knowledge Base editor aligned with SkillEditor (1:4 tree + editor, INDEX.md creation, image paste/preview).
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
} from "react";
import type { KbDefinition } from "@nango/shared";
import {
  Check,
  Copy,
  Eye,
  Image as ImageIcon,
  Pencil,
  RotateCcw,
  Save,
  Trash2,
  Upload,
} from "lucide-react";
import { api, type KbFileDto } from "../../lib/api";
import { sanitizeDraft, useCoeditingStore } from "../../store/coediting";
import { useWorkbenchStore } from "../../store/workbench";
import { MessageResponse } from "../ai-elements";
import { DeleteConfirmDialog } from "../DeleteConfirmDialog";
import { KbFileTree } from "./KbFileTree";

interface KbEditorProps {
  kbId?: string | null;
  kb?: KbDefinition;
}

const DEFAULT_KB_TEMPLATE = `---
name: my-knowledge-base
description: Describe what knowledge this base covers so bound agents know when to consult it.
version: 1.0.0
enabled: true
---

# My Knowledge Base

Write an overview or wiki maintenance notes here.
`;

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;

function extractFrontmatterName(rawMd: string): string | null {
  const fmMatch = rawMd.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return null;
  const nameMatch = fmMatch[1]?.match(/^name:\s*(.+?)\s*$/m);
  if (!nameMatch?.[1]) return null;
  return nameMatch[1].replace(/^['"]|['"]$/g, "").trim() || null;
}

function slugifyKbId(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result ?? "");
      resolve(res.includes(",") ? res.slice(res.indexOf(",") + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function rewritePreviewMarkdown(kbId: string, activePath: string, raw: string): string {
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const activeDir = activePath.includes("/")
    ? activePath.slice(0, activePath.lastIndexOf("/"))
    : "";
  return body.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt: string, href: string) => {
    const clean = href.trim();
    if (/^(https?:|data:|\/)/i.test(clean)) return `![${alt}](${clean})`;
    const parts = (activeDir ? `${activeDir}/${clean}` : clean).split("/");
    const resolved: string[] = [];
    for (const seg of parts) {
      if (!seg || seg === ".") continue;
      if (seg === "..") resolved.pop();
      else resolved.push(seg);
    }
    return `![${alt}](${api.getKbRawUrl(kbId, resolved.join("/"))})`;
  });
}

export function KbEditor({ kbId, kb }: KbEditorProps) {
  const { workspace, refreshWorkspace, selectItem, setEditorDirty } = useWorkbenchStore();
  const registerEditor = useCoeditingStore((s) => s.registerEditor);
  const unregisterEditor = useCoeditingStore((s) => s.unregisterEditor);
  const setWorkspaceContext = useCoeditingStore((s) => s.setWorkspaceContext);

  const isNew = !kbId || !kb;
  const indexFile = kb?.indexFile ?? "INDEX.md";
  const [selectedPath, setSelectedPath] = useState(indexFile);
  const [loadedPath, setLoadedPath] = useState<string | null>(isNew ? indexFile : null);
  const [fileInfo, setFileInfo] = useState<KbFileDto | null>(() =>
    isNew
      ? {
          path: "INDEX.md",
          content: DEFAULT_KB_TEMPLATE,
          encoding: "utf8",
          mimeType: "text/markdown",
          size: DEFAULT_KB_TEMPLATE.length,
        }
      : null,
  );
  const [baselineContent, setBaselineContent] = useState<string>(() =>
    isNew ? DEFAULT_KB_TEMPLATE : "",
  );
  const [draftContent, setDraftContent] = useState<string>(() =>
    isNew ? DEFAULT_KB_TEMPLATE : "",
  );
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<
    { kind: "kb" } | { kind: "file"; path: string } | null
  >(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aiProposed, setAiProposed] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const [pathPrompt, setPathPrompt] = useState<{
    mode: "add" | "rename";
    fromPath?: string;
    value: string;
  } | null>(null);

  const imageInputRef = useRef<HTMLInputElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const baselineRef = useRef(baselineContent);
  useEffect(() => {
    baselineRef.current = baselineContent;
  }, [baselineContent]);

  const loading = !isNew && loadedPath !== selectedPath;
  const isBinary = fileInfo?.encoding === "base64";
  const dirty = isNew || (!isBinary && draftContent !== baselineContent);

  useEffect(() => {
    setEditorDirty(!isNew && dirty);
    return () => setEditorDirty(false);
  }, [isNew, dirty, setEditorDirty]);

  const fetchFile = useCallback(
    async (relPath: string) => {
      if (!kbId) return;
      try {
        const { file } = await api.readKbFile(kbId, relPath);
        setError(null);
        setFileInfo(file);
        setBaselineContent(file.encoding === "base64" ? "" : file.content);
        setDraftContent(file.encoding === "base64" ? "" : file.content);
        setLoadedPath(relPath);
        setAiProposed(false);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to read file");
        setLoadedPath(relPath);
      }
    },
    [kbId],
  );

  useEffect(() => {
    if (isNew || !kbId) return;
    let cancelled = false;
    api
      .readKbFile(kbId, indexFile)
      .then(({ file }) => {
        if (cancelled) return;
        setError(null);
        setFileInfo(file);
        setBaselineContent(file.encoding === "base64" ? "" : file.content);
        setDraftContent(file.encoding === "base64" ? "" : file.content);
        setLoadedPath(indexFile);
        setAiProposed(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Failed to read file");
        setLoadedPath(indexFile);
      });
    return () => {
      cancelled = true;
    };
  }, [isNew, kbId, indexFile]);

  const editorKey = kbId ?? "__new__";
  useEffect(() => {
    const instanceId = `kb:${editorKey}`;
    registerEditor({
      instanceId,
      resourceType: "kb",
      resourceId: editorKey,
      isReadOnly: isBinary,
      applyDraft: (patch) => {
        if (typeof patch.content === "string") {
          setDraftContent(patch.content);
          setAiProposed(true);
          return ["content"];
        }
        return [];
      },
      discardDraft: () => {
        setDraftContent(baselineRef.current);
        setAiProposed(false);
      },
    });
    return () => unregisterEditor(instanceId);
  }, [editorKey, isBinary, registerEditor, unregisterEditor]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setWorkspaceContext({
        view: "kb-editor",
        resourceType: "kb",
        resourceId: `${editorKey}:${selectedPath}`,
        draft: sanitizeDraft({ path: selectedPath, content: draftContent.slice(0, 6000) }),
      });
    }, 150);
    return () => clearTimeout(timer);
  }, [editorKey, selectedPath, draftContent, setWorkspaceContext]);

  const allFiles = useMemo(
    () => [...(kb?.pages ?? []), ...(kb?.assets ?? []), ...(kb?.sources ?? [])],
    [kb?.pages, kb?.assets, kb?.sources],
  );

  function handleSelectFile(nextPath: string) {
    if (nextPath === selectedPath) return;
    if (dirty && !window.confirm(`Discard unsaved changes to ${selectedPath}?`)) return;
    setSelectedPath(nextPath);
    if (!isNew) void fetchFile(nextPath);
  }

  async function handleSave() {
    setError(null);
    let targetId = kbId ?? "";
    if (isNew) {
      const rawName = extractFrontmatterName(draftContent);
      if (!rawName) {
        setError("Set a valid `name` in INDEX.md frontmatter before saving.");
        return;
      }
      targetId = slugifyKbId(rawName);
      if (!SAFE_ID.test(targetId)) {
        setError(
          "Frontmatter `name` must contain ASCII letters or numbers to derive a KB directory ID.",
        );
        return;
      }
      if (workspace?.kbs.some((k) => k.id === targetId)) {
        setError(`Knowledge base "${targetId}" already exists. Choose a different name.`);
        return;
      }
    }

    setSaving(true);
    try {
      await api.writeKbFile(targetId, selectedPath, draftContent, "utf8");
      setBaselineContent(draftContent);
      setAiProposed(false);
      await refreshWorkspace();
      if (isNew) selectItem(targetId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save file");
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmDelete() {
    if (!kbId || !deleteTarget) return;
    setDeleting(true);
    setError(null);
    try {
      if (deleteTarget.kind === "kb") {
        await api.deleteKb(kbId);
        setDeleteTarget(null);
        await refreshWorkspace();
        selectItem(null);
      } else {
        await api.deleteKbFile(kbId, deleteTarget.path);
        setDeleteTarget(null);
        await refreshWorkspace();
        if (selectedPath === deleteTarget.path) {
          setSelectedPath(indexFile);
          void fetchFile(indexFile);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete");
    } finally {
      setDeleting(false);
    }
  }

  async function handleConfirmPathPrompt() {
    if (!pathPrompt || !kbId) return;
    let target = pathPrompt.value.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!target || target === indexFile) {
      setPathPrompt(null);
      return;
    }
    if (pathPrompt.mode === "add" && !/\.[a-z0-9]+$/i.test(target)) {
      target = `${target}.md`;
    }
    setError(null);
    try {
      if (pathPrompt.mode === "add") {
        const title = target
          .split("/")
          .pop()!
          .replace(/\.[^.]+$/, "");
        const initial = target.toLowerCase().endsWith(".md")
          ? `---\ndescription: \n---\n\n# ${title}\n\n`
          : "";
        await api.writeKbFile(kbId, target, initial, "utf8");
        await refreshWorkspace();
        setPathPrompt(null);
        setSelectedPath(target);
        setMode("edit");
        void fetchFile(target);
      } else if (pathPrompt.fromPath) {
        await api.renameKbFile(kbId, pathPrompt.fromPath, target);
        await refreshWorkspace();
        setPathPrompt(null);
        if (selectedPath === pathPrompt.fromPath) {
          setSelectedPath(target);
          void fetchFile(target);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "File operation failed");
    }
  }

  async function uploadImageAsset(file: File): Promise<string | null> {
    if (!kbId) return null;
    const ext = file.name.includes(".") ? file.name.slice(file.name.lastIndexOf(".")) : ".png";
    const safeName = file.name
      ? file.name.replace(/[^a-zA-Z0-9._-]+/g, "-")
      : `img-${Date.now()}${ext}`;
    const targetPath = `assets/${Date.now()}-${safeName}`;
    const b64 = await fileToBase64(file);
    const res = await api.writeKbFile(kbId, targetPath, b64, "base64");
    await refreshWorkspace();
    return res.path;
  }

  async function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    if (!kbId || isBinary) return;
    const imgItem = [...e.clipboardData.items].find((it) => it.type.startsWith("image/"));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    try {
      const savedPath = await uploadImageAsset(file);
      if (savedPath) {
        const depth = selectedPath.split("/").length - 1;
        const prefix = depth > 0 ? "../".repeat(depth) : "";
        setDraftContent((prev) => `${prev}\n![image](${prefix}${savedPath})\n`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to paste image");
    }
  }

  async function handleUploadImageChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    try {
      const savedPath = await uploadImageAsset(file);
      if (savedPath && !isBinary) {
        const depth = selectedPath.split("/").length - 1;
        const prefix = depth > 0 ? "../".repeat(depth) : "";
        setDraftContent((prev) => `${prev}\n![${file.name}](${prefix}${savedPath})\n`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to upload image");
    }
  }

  async function handleImportFilesChange(e: ChangeEvent<HTMLInputElement>) {
    const list = e.target.files ? [...e.target.files] : [];
    e.target.value = "";
    if (!kbId || list.length === 0) return;
    setError(null);
    setSaving(true);
    try {
      const payload: Array<{ path: string; content: string; encoding: "utf8" | "base64" }> = [];
      for (const f of list) {
        const relRaw = (f.webkitRelativePath || f.name).replace(/\\/g, "/");
        const parts = relRaw.split("/").filter(Boolean);
        const rel = parts.length > 1 ? parts.slice(1).join("/") : parts[0]!;
        if (rel.startsWith(".") || rel.includes("/.")) continue;
        const isImg = /\.(png|jpe?g|webp|gif|svg)$/i.test(rel);
        payload.push({
          path: rel,
          content: isImg ? await fileToBase64(f) : await f.text(),
          encoding: isImg ? "base64" : "utf8",
        });
      }
      if (payload.length > 0) {
        await api.importKbFiles(kbId, payload);
        await refreshWorkspace();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to import files");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="flex min-w-0 flex-1 overflow-hidden">
      {/* Left column: KB file tree (1:4 with editor, aligned with SkillEditor) */}
      <div className="min-w-[180px] flex-[1] overflow-hidden">
        <KbFileTree
          indexFile={indexFile}
          files={allFiles}
          selected={selectedPath}
          onSelect={handleSelectFile}
          readOnly={isNew}
          dirtyPath={dirty ? selectedPath : null}
          onAdd={(folder) =>
            setPathPrompt({
              mode: "add",
              value: folder ? `${folder}/` : "",
            })
          }
          onRename={(fromPath) =>
            setPathPrompt({
              mode: "rename",
              fromPath,
              value: fromPath,
            })
          }
          onDelete={(relPath) => setDeleteTarget({ kind: "file", path: relPath })}
        />
      </div>

      {/* Right column: Document editor / preview */}
      <div className="flex min-w-0 flex-[4] flex-col overflow-hidden">
        <div className="flex h-10 flex-shrink-0 items-center justify-between gap-3 border-b border-border px-4">
          <div className="flex min-w-0 items-center">
            <span className="truncate font-mono text-xs font-medium text-foreground">
              {selectedPath}
            </span>
          </div>

          <div className="flex flex-shrink-0 items-center gap-1.5">
            {!isNew && !isBinary && selectedPath.toLowerCase().endsWith(".md") && (
              <button
                type="button"
                onClick={() => setMode((m) => (m === "edit" ? "preview" : "edit"))}
                className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                {mode === "edit" ? <Eye className="h-3 w-3" /> : <Pencil className="h-3 w-3" />}
                <span>{mode === "edit" ? "Preview" : "Edit"}</span>
              </button>
            )}
            {!isNew && (
              <>
                <button
                  type="button"
                  onClick={() => imageInputRef.current?.click()}
                  title="Upload image to assets/"
                  className="rounded-md border border-border p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <ImageIcon className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => importInputRef.current?.click()}
                  title="Import files"
                  className="rounded-md border border-border p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <Upload className="h-3.5 w-3.5" />
                </button>
              </>
            )}
            {dirty && !isNew && (
              <button
                type="button"
                onClick={() => {
                  setDraftContent(baselineContent);
                  setAiProposed(false);
                }}
                className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
              >
                <RotateCcw className="h-3 w-3" /> Discard
              </button>
            )}
            <button
              type="button"
              disabled={!dirty || saving || isBinary}
              onClick={() => void handleSave()}
              className={`flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition disabled:opacity-40 ${
                dirty
                  ? "bg-amber-500 text-black hover:bg-amber-400"
                  : "bg-secondary text-secondary-foreground"
              }`}
            >
              <Save className="h-3 w-3" />
              <span>{saving ? "Saving…" : "Save"}</span>
            </button>
            {!isNew && (
              <button
                type="button"
                onClick={() => setDeleteTarget({ kind: "kb" })}
                title="Delete knowledge base"
                className="rounded-md border border-border p-1 text-muted-foreground hover:border-destructive/50 hover:text-destructive"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        <input
          ref={imageInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => void handleUploadImageChange(e)}
        />
        <input
          ref={importInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => void handleImportFilesChange(e)}
        />

        {pathPrompt && (
          <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-4 py-2 text-xs">
            <span className="text-muted-foreground">
              {pathPrompt.mode === "add" ? "New page path:" : `Rename ${pathPrompt.fromPath} to:`}
            </span>
            <input
              autoFocus
              value={pathPrompt.value}
              onChange={(e) => setPathPrompt({ ...pathPrompt, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleConfirmPathPrompt();
                if (e.key === "Escape") setPathPrompt(null);
              }}
              placeholder="architecture/auth-flow.md"
              className="min-w-0 flex-1 rounded border border-input bg-background px-2 py-1 font-mono text-xs outline-none"
            />
            <button
              type="button"
              onClick={() => void handleConfirmPathPrompt()}
              className="rounded bg-indigo-600 px-2.5 py-1 font-medium text-white hover:bg-indigo-500"
            >
              {pathPrompt.mode === "add" ? "Create" : "Rename"}
            </button>
            <button
              type="button"
              onClick={() => setPathPrompt(null)}
              className="rounded border border-border px-2 py-1 hover:bg-accent"
            >
              Cancel
            </button>
          </div>
        )}

        {aiProposed && (
          <div className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-1.5 text-xs text-amber-400">
            AI proposed draft changes — review and click Save to persist.
          </div>
        )}

        {error && (
          <div className="border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        <div className="flex min-h-0 flex-1 flex-col p-4">
          {loading ? (
            <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
              Loading {selectedPath}…
            </div>
          ) : isBinary && kbId ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 overflow-auto rounded-lg border border-border bg-card p-6">
              <img
                src={api.getKbRawUrl(kbId, selectedPath)}
                alt={selectedPath}
                className="max-h-[60vh] max-w-full rounded-md border border-border object-contain"
              />
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard
                    .writeText(`![${selectedPath}](${selectedPath})`)
                    .then(() => {
                      setCopiedSnippet(true);
                      setTimeout(() => setCopiedSnippet(false), 1500);
                    });
                }}
                className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent"
              >
                {copiedSnippet ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                <span>{copiedSnippet ? "Copied Markdown" : "Copy Markdown Link"}</span>
              </button>
            </div>
          ) : mode === "preview" && kbId ? (
            <div className="flex-1 overflow-y-auto rounded-lg border border-border bg-card p-5 text-sm">
              <MessageResponse>
                {rewritePreviewMarkdown(kbId, selectedPath, draftContent)}
              </MessageResponse>
            </div>
          ) : (
            <textarea
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
              onPaste={(e) => void handlePaste(e)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  if (dirty && !saving) void handleSave();
                }
              }}
              spellCheck={false}
              placeholder="Write Markdown here… Paste screenshots directly to save into assets/."
              className="h-full w-full flex-1 resize-none rounded-lg border border-border bg-card p-3 font-mono text-xs leading-relaxed outline-none focus:border-primary/60"
            />
          )}
        </div>
      </div>

      <DeleteConfirmDialog
        open={Boolean(deleteTarget)}
        title={deleteTarget?.kind === "kb" ? "Delete knowledge base" : "Delete file"}
        description={
          deleteTarget?.kind === "kb" ? (
            <>
              Permanently delete <strong>{kb?.name ?? kbId}</strong> and all its files? This cannot
              be undone.
            </>
          ) : (
            <>
              Permanently delete <strong>{deleteTarget?.path}</strong>?
            </>
          )
        }
        deleting={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </main>
  );
}
