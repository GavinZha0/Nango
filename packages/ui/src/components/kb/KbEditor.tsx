// File-first Knowledge Base editor aligned with SkillEditor (1:4 tree + editor, INDEX.md creation, image paste/preview).
import {
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type MouseEvent,
} from "react";
import type { KbDefinition, KbFileDto } from "@nango/shared";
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
import { useFolderAssetEditor } from "../../hooks/useFolderAssetEditor";
import { api } from "../../lib/api";
import { fileToBase64 } from "../../lib/file-utils";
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

const INITIAL_NEW_KB_FILE: KbFileDto = {
  path: "INDEX.md",
  content: DEFAULT_KB_TEMPLATE,
  encoding: "utf8",
  mimeType: "text/markdown",
  size: DEFAULT_KB_TEMPLATE.length,
};

function resolveKbRelativeLink(
  activePath: string,
  href: string,
  knownPaths: ReadonlySet<string>,
): string | null {
  const clean = href.trim().split("#")[0]?.split("?")[0] ?? "";
  if (!clean || /^(https?:|mailto:|data:|\/)/i.test(clean)) return null;
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    // Keep raw path if percent-encoding is malformed.
  }
  const activeDir = activePath.includes("/")
    ? activePath.slice(0, activePath.lastIndexOf("/"))
    : "";
  const resolved: string[] = [];
  for (const seg of (activeDir ? `${activeDir}/${decoded}` : decoded).split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") resolved.pop();
    else resolved.push(seg);
  }
  const candidate = resolved.join("/");
  if (knownPaths.has(candidate)) return candidate;
  if (!candidate.toLowerCase().endsWith(".md") && knownPaths.has(`${candidate}.md`)) {
    return `${candidate}.md`;
  }
  return null;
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
  const { workspace, refreshWorkspace } = useWorkbenchStore();

  const isNew = !kbId || !kb;
  const indexFile = kb?.indexFile ?? "INDEX.md";
  // Existing KB pages open in Preview as a reading surface; new KBs start in Edit mode.
  const [mode, setMode] = useState<"edit" | "preview">(isNew ? "edit" : "preview");
  const [importing, setImporting] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const imageInputRef = useRef<HTMLInputElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);

  const existingIds = useMemo(
    () => new Set((workspace?.kbs ?? []).map((k) => k.id)),
    [workspace?.kbs],
  );

  const editor = useFolderAssetEditor<KbFileDto>({
    resourceType: "kb",
    assetLabel: "knowledge base",
    assetId: kbId,
    isNew,
    primaryFile: indexFile,
    initialFile: INITIAL_NEW_KB_FILE,
    defaultTemplate: DEFAULT_KB_TEMPLATE,
    existingIds,
    readFile: (id, relPath) => api.readKbFile(id, relPath).then((r) => r.file),
    writeFile: async (id, relPath, content) => {
      await api.writeKbFile(id, relPath, content, "utf8");
    },
    renameFile: async (id, fromPath, toPath) => {
      await api.renameKbFile(id, fromPath, toPath);
    },
    deleteAsset: async (id) => {
      await api.deleteKb(id);
    },
    deleteFile: async (id, relPath) => {
      await api.deleteKbFile(id, relPath);
    },
    normalizeAddPath: (raw) => (/\.[a-z0-9]+$/i.test(raw) ? raw : `${raw}.md`),
    buildNewFileContent: (target) => {
      const title = target
        .split("/")
        .pop()!
        .replace(/\.[^.]+$/, "");
      return target.toLowerCase().endsWith(".md")
        ? `---\ndescription: \n---\n\n# ${title}\n\n`
        : "";
    },
    applyCoeditPatch: (patch, { setDraftContent }) => {
      if (typeof patch.content === "string") {
        setDraftContent(patch.content);
        return ["content"];
      }
      return [];
    },
    contextResourceId: (editorKey, selectedPath) => `${editorKey}:${selectedPath}`,
    maxContextChars: 6000,
  });

  const busy = editor.saving || importing;
  const isMarkdown = editor.selectedPath.toLowerCase().endsWith(".md");

  const allFiles = useMemo(
    () => [...(kb?.pages ?? []), ...(kb?.assets ?? []), ...(kb?.sources ?? [])],
    [kb?.pages, kb?.assets, kb?.sources],
  );
  const knownPaths = useMemo(() => new Set([indexFile, ...allFiles]), [indexFile, allFiles]);

  function handlePreviewClick(e: MouseEvent<HTMLDivElement>) {
    const anchor = (e.target as HTMLElement | null)?.closest("a");
    const href = anchor?.getAttribute("href");
    if (!href) return;
    const target = resolveKbRelativeLink(editor.selectedPath, href, knownPaths);
    if (!target) return;
    e.preventDefault();
    editor.handleSelectFile(target);
  }

  async function handleConfirmPathPrompt() {
    const wasAdd = editor.pathPrompt?.mode === "add";
    await editor.handleConfirmPathPrompt();
    if (wasAdd) setMode("edit");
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
    if (!kbId || editor.isBinary) return;
    const imgItem = [...e.clipboardData.items].find((it) => it.type.startsWith("image/"));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    try {
      const savedPath = await uploadImageAsset(file);
      if (savedPath) {
        const depth = editor.selectedPath.split("/").length - 1;
        const prefix = depth > 0 ? "../".repeat(depth) : "";
        editor.setDraftContent((prev) => `${prev}\n![image](${prefix}${savedPath})\n`);
      }
    } catch (err) {
      editor.setError(err instanceof Error ? err.message : "Failed to paste image");
    }
  }

  async function handleUploadImageChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    editor.setError(null);
    try {
      const savedPath = await uploadImageAsset(file);
      if (savedPath && !editor.isBinary) {
        const depth = editor.selectedPath.split("/").length - 1;
        const prefix = depth > 0 ? "../".repeat(depth) : "";
        editor.setDraftContent((prev) => `${prev}\n![${file.name}](${prefix}${savedPath})\n`);
      }
    } catch (err) {
      editor.setError(err instanceof Error ? err.message : "Failed to upload image");
    }
  }

  async function handleImportFilesChange(e: ChangeEvent<HTMLInputElement>) {
    const list = e.target.files ? [...e.target.files] : [];
    e.target.value = "";
    if (!kbId || list.length === 0) return;
    editor.setError(null);
    setImporting(true);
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
      editor.setError(err instanceof Error ? err.message : "Failed to import files");
    } finally {
      setImporting(false);
    }
  }

  return (
    <main className="flex min-w-0 flex-1 overflow-hidden">
      {/* Left column: KB file tree (1:4 with editor, aligned with SkillEditor) */}
      <div className="min-w-[180px] flex-[1] overflow-hidden">
        <KbFileTree
          indexFile={indexFile}
          files={allFiles}
          selected={editor.selectedPath}
          onSelect={editor.handleSelectFile}
          readOnly={isNew}
          dirtyPath={editor.dirty ? editor.selectedPath : null}
          onAdd={(folder) =>
            editor.setPathPrompt({
              mode: "add",
              value: folder ? `${folder}/` : "",
            })
          }
          onRename={(fromPath) =>
            editor.setPathPrompt({
              mode: "rename",
              fromPath,
              value: fromPath,
            })
          }
          onDelete={(relPath) => editor.setDeleteTarget({ kind: "file", path: relPath })}
        />
      </div>

      {/* Right column: Document editor / preview */}
      <div className="flex min-w-0 flex-[4] flex-col overflow-hidden">
        <div className="flex h-10 flex-shrink-0 items-center justify-between gap-3 border-b border-border px-4">
          <div className="flex min-w-0 items-center">
            <span className="truncate font-mono text-xs font-medium text-foreground">
              {editor.selectedPath}
            </span>
          </div>

          <div className="flex flex-shrink-0 items-center gap-1.5">
            {!isNew && !editor.isBinary && isMarkdown && (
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
            {editor.dirty && !isNew && (
              <button
                type="button"
                onClick={() => {
                  editor.setDraftContent(editor.baselineContent);
                  editor.setAiProposed(false);
                }}
                className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
              >
                <RotateCcw className="h-3 w-3" /> Discard
              </button>
            )}
            <button
              type="button"
              disabled={!editor.dirty || busy || editor.isBinary}
              onClick={() => void editor.handleSave()}
              className={`flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition disabled:opacity-40 ${
                editor.dirty
                  ? "bg-amber-500 text-black hover:bg-amber-400"
                  : "bg-secondary text-secondary-foreground"
              }`}
            >
              <Save className="h-3 w-3" />
              <span>{busy ? "Saving…" : "Save"}</span>
            </button>
            {!isNew && (
              <button
                type="button"
                onClick={() => editor.setDeleteTarget({ kind: "asset" })}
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

        {editor.pathPrompt && (
          <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-4 py-2 text-xs">
            <span className="text-muted-foreground">
              {editor.pathPrompt.mode === "add"
                ? "New page path:"
                : `Rename ${editor.pathPrompt.fromPath} to:`}
            </span>
            <input
              autoFocus
              value={editor.pathPrompt.value}
              onChange={(e) =>
                editor.setPathPrompt(
                  editor.pathPrompt ? { ...editor.pathPrompt, value: e.target.value } : null,
                )
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleConfirmPathPrompt();
                if (e.key === "Escape") editor.setPathPrompt(null);
              }}
              placeholder="architecture/auth-flow.md"
              className="min-w-0 flex-1 rounded border border-input bg-background px-2 py-1 font-mono text-xs outline-none"
            />
            <button
              type="button"
              onClick={() => void handleConfirmPathPrompt()}
              className="rounded bg-indigo-600 px-2.5 py-1 font-medium text-white hover:bg-indigo-500"
            >
              {editor.pathPrompt.mode === "add" ? "Create" : "Rename"}
            </button>
            <button
              type="button"
              onClick={() => editor.setPathPrompt(null)}
              className="rounded border border-border px-2 py-1 hover:bg-accent"
            >
              Cancel
            </button>
          </div>
        )}

        {editor.aiProposed && (
          <div className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-1.5 text-xs text-amber-400">
            AI proposed draft changes — review and click Save to persist.
          </div>
        )}

        {editor.error && (
          <div className="border-b border-destructive/40 bg-destructive/10 px-4 py-2 text-xs text-destructive">
            {editor.error}
          </div>
        )}

        <div className="flex min-h-0 flex-1 flex-col p-4">
          {editor.loading ? (
            <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
              Loading {editor.selectedPath}…
            </div>
          ) : editor.isBinary && kbId ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 overflow-auto rounded-lg border border-border bg-card p-6">
              <img
                src={api.getKbRawUrl(kbId, editor.selectedPath)}
                alt={editor.selectedPath}
                className="max-h-[60vh] max-w-full rounded-md border border-border object-contain"
              />
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard
                    .writeText(`![${editor.selectedPath}](${editor.selectedPath})`)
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
          ) : mode === "preview" && isMarkdown && kbId ? (
            <div
              onClick={handlePreviewClick}
              className="flex-1 overflow-y-auto rounded-lg border border-border bg-card p-5 text-sm"
            >
              <MessageResponse linkSafety={{ enabled: false }}>
                {rewritePreviewMarkdown(kbId, editor.selectedPath, editor.draftContent)}
              </MessageResponse>
            </div>
          ) : (
            <textarea
              value={editor.draftContent}
              onChange={(e) => editor.setDraftContent(e.target.value)}
              onPaste={(e) => void handlePaste(e)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  if (editor.dirty && !busy) void editor.handleSave();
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
        open={Boolean(editor.deleteTarget)}
        title={editor.deleteTarget?.kind === "asset" ? "Delete knowledge base" : "Delete file"}
        description={
          editor.deleteTarget?.kind === "asset" ? (
            <>
              Permanently delete <strong>{kb?.name ?? kbId}</strong> and all its files? This cannot
              be undone.
            </>
          ) : (
            <>
              Permanently delete <strong>{editor.deleteTarget?.path}</strong>?
            </>
          )
        }
        deleting={editor.deleting}
        onCancel={() => editor.setDeleteTarget(null)}
        onConfirm={() => void editor.handleConfirmDelete()}
      />
    </main>
  );
}
