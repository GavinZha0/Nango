// Shared file-backed folder-asset editor state & lifecycle hook for SkillEditor and KbEditor.
import { useCallback, useEffect, useRef, useState } from "react";
import { slugifyId } from "@nango/shared";
import { sanitizeDraft, useCoeditingStore } from "../store/coediting";
import { useWorkbenchStore } from "../store/workbench";

const SAFE_ASSET_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;

export function parseSimpleFrontmatter(rawMd: string): {
  fields: Record<string, string>;
  body: string;
} {
  const fmMatch = rawMd.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!fmMatch) return { fields: {}, body: rawMd };
  const fields: Record<string, string> = {};
  for (const line of (fmMatch[1] ?? "").split(/\r?\n/)) {
    const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.+?)\s*$/);
    if (m?.[1] && m[2]) {
      fields[m[1]] = m[2].replace(/^['"]|['"]$/g, "").trim();
    }
  }
  return { fields, body: (fmMatch[2] ?? "").trim() };
}

export function extractFrontmatterName(rawMd: string): string | null {
  return parseSimpleFrontmatter(rawMd).fields.name || null;
}

export interface FolderAssetFile {
  path: string;
  content: string;
  encoding: "utf8" | "base64";
  size: number;
  mimeType?: string;
}

export interface FolderAssetPathPrompt {
  mode: "add" | "rename";
  fromPath?: string;
  value: string;
}

export interface UseFolderAssetEditorOptions<TFile extends FolderAssetFile> {
  resourceType: "skill" | "kb";
  assetLabel: string;
  assetId: string | null | undefined;
  isNew: boolean;
  primaryFile: string;
  initialFile: TFile;
  defaultTemplate: string;
  existingIds: ReadonlySet<string>;
  readFile: (id: string, relPath: string) => Promise<TFile>;
  writeFile: (id: string, relPath: string, content: string) => Promise<void>;
  renameFile: (id: string, fromPath: string, toPath: string) => Promise<void>;
  deleteAsset: (id: string) => Promise<void>;
  deleteFile: (id: string, relPath: string) => Promise<void>;
  normalizeAddPath?: (raw: string) => string;
  buildNewFileContent?: (targetPath: string) => string;
  applyCoeditPatch: (
    patch: Record<string, unknown>,
    ctx: { selectedPath: string; setDraftContent: React.Dispatch<React.SetStateAction<string>> },
  ) => string[];
  contextResourceId?: (editorKey: string, selectedPath: string) => string;
  maxContextChars?: number;
}

export function useFolderAssetEditor<TFile extends FolderAssetFile>(
  opts: UseFolderAssetEditorOptions<TFile>,
) {
  const {
    resourceType,
    assetLabel,
    assetId,
    isNew,
    primaryFile,
    initialFile,
    defaultTemplate,
    existingIds,
    readFile,
    writeFile,
    renameFile,
    deleteAsset,
    deleteFile,
    normalizeAddPath,
    buildNewFileContent,
    applyCoeditPatch,
    contextResourceId,
    maxContextChars,
  } = opts;

  const { refreshWorkspace, selectItem, setEditorDirty } = useWorkbenchStore();
  const registerEditor = useCoeditingStore((s) => s.registerEditor);
  const unregisterEditor = useCoeditingStore((s) => s.unregisterEditor);
  const setWorkspaceContext = useCoeditingStore((s) => s.setWorkspaceContext);

  const [selectedPath, setSelectedPath] = useState(primaryFile);
  const [loadedPath, setLoadedPath] = useState<string | null>(isNew ? primaryFile : null);
  const [fileInfo, setFileInfo] = useState<TFile | null>(() => (isNew ? initialFile : null));
  const [baselineContent, setBaselineContent] = useState<string>(() =>
    isNew ? defaultTemplate : "",
  );
  const [draftContent, setDraftContent] = useState<string>(() => (isNew ? defaultTemplate : ""));
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<
    { kind: "asset" } | { kind: "file"; path: string } | null
  >(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aiProposed, setAiProposed] = useState(false);
  const [pathPrompt, setPathPrompt] = useState<FolderAssetPathPrompt | null>(null);

  const baselineRef = useRef(baselineContent);
  useEffect(() => {
    baselineRef.current = baselineContent;
  }, [baselineContent]);

  const readFileRef = useRef(readFile);
  const applyCoeditPatchRef = useRef(applyCoeditPatch);
  const contextResourceIdRef = useRef(contextResourceId);
  useEffect(() => {
    readFileRef.current = readFile;
    applyCoeditPatchRef.current = applyCoeditPatch;
    contextResourceIdRef.current = contextResourceId;
  }, [readFile, applyCoeditPatch, contextResourceId]);

  const loading = !isNew && loadedPath !== selectedPath;
  const isBinary = fileInfo?.encoding === "base64";
  const dirty = isNew || (!isBinary && draftContent !== baselineContent);

  useEffect(() => {
    setEditorDirty(!isNew && dirty);
    return () => setEditorDirty(false);
  }, [isNew, dirty, setEditorDirty]);

  const fetchFile = useCallback(
    async (relPath: string) => {
      if (!assetId) return;
      try {
        const file = await readFileRef.current(assetId, relPath);
        setError(null);
        setFileInfo(file);
        const text = file.encoding === "base64" ? "" : file.content;
        setBaselineContent(text);
        setDraftContent(text);
        setLoadedPath(relPath);
        setAiProposed(false);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to read file");
        setLoadedPath(relPath);
      }
    },
    [assetId],
  );

  // Initial load for existing assets
  useEffect(() => {
    if (isNew || !assetId) return;
    let cancelled = false;
    readFileRef
      .current(assetId, primaryFile)
      .then((file) => {
        if (cancelled) return;
        setError(null);
        setFileInfo(file);
        const text = file.encoding === "base64" ? "" : file.content;
        setBaselineContent(text);
        setDraftContent(text);
        setLoadedPath(primaryFile);
        setAiProposed(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Failed to read file");
        setLoadedPath(primaryFile);
      });
    return () => {
      cancelled = true;
    };
  }, [isNew, assetId, primaryFile]);

  const editorKey = assetId ?? "__new__";

  useEffect(() => {
    const instanceId = `${resourceType}:${editorKey}`;
    registerEditor({
      instanceId,
      resourceType,
      resourceId: editorKey,
      isReadOnly: isBinary,
      applyDraft: (patch) => {
        const applied = applyCoeditPatchRef.current(patch, { selectedPath, setDraftContent });
        if (applied.length > 0) setAiProposed(true);
        return applied;
      },
      discardDraft: () => {
        setDraftContent(baselineRef.current);
        setAiProposed(false);
      },
    });
    return () => unregisterEditor(instanceId);
  }, [editorKey, resourceType, selectedPath, isBinary, registerEditor, unregisterEditor]);

  useEffect(() => {
    const timer = setTimeout(() => {
      const content = maxContextChars ? draftContent.slice(0, maxContextChars) : draftContent;
      setWorkspaceContext({
        view: `${resourceType}-editor`,
        resourceType,
        resourceId: contextResourceIdRef.current
          ? contextResourceIdRef.current(editorKey, selectedPath)
          : editorKey,
        draft: sanitizeDraft({ path: selectedPath, content }),
      });
    }, 150);
    return () => clearTimeout(timer);
  }, [editorKey, resourceType, selectedPath, draftContent, maxContextChars, setWorkspaceContext]);

  function handleSelectFile(nextPath: string) {
    if (nextPath === selectedPath) return;
    if (dirty && !window.confirm(`Discard unsaved changes to ${selectedPath}?`)) {
      return;
    }
    setSelectedPath(nextPath);
    if (!isNew) void fetchFile(nextPath);
  }

  async function handleSave() {
    setError(null);
    let targetId = assetId ?? "";
    if (isNew) {
      const rawName = extractFrontmatterName(draftContent);
      if (!rawName) {
        setError(`Set a valid \`name\` in ${primaryFile} frontmatter before saving.`);
        return;
      }
      targetId = slugifyId(rawName, 63);
      if (!SAFE_ASSET_ID.test(targetId)) {
        setError(
          `Frontmatter \`name\` must contain ASCII letters or numbers to derive a ${assetLabel} directory ID.`,
        );
        return;
      }
      if (existingIds.has(targetId)) {
        setError(
          `${assetLabel.charAt(0).toUpperCase()}${assetLabel.slice(1)} "${targetId}" already exists. Choose a different name in frontmatter.`,
        );
        return;
      }
    }

    setSaving(true);
    try {
      await writeFile(targetId, selectedPath, draftContent);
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
    if (!assetId || !deleteTarget) return;
    setDeleting(true);
    setError(null);
    try {
      if (deleteTarget.kind === "asset") {
        await deleteAsset(assetId);
        setDeleteTarget(null);
        await refreshWorkspace();
        selectItem(null);
      } else {
        await deleteFile(assetId, deleteTarget.path);
        setDeleteTarget(null);
        await refreshWorkspace();
        if (selectedPath === deleteTarget.path) {
          setSelectedPath(primaryFile);
          void fetchFile(primaryFile);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete");
    } finally {
      setDeleting(false);
    }
  }

  async function handleConfirmPathPrompt() {
    if (!pathPrompt || !assetId) return;
    let target = pathPrompt.value.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!target || target === primaryFile) {
      setPathPrompt(null);
      return;
    }
    if (pathPrompt.mode === "add" && normalizeAddPath) {
      target = normalizeAddPath(target);
    }
    setError(null);
    try {
      if (pathPrompt.mode === "add") {
        const initialContent = buildNewFileContent ? buildNewFileContent(target) : "";
        await writeFile(assetId, target, initialContent);
        await refreshWorkspace();
        setPathPrompt(null);
        setSelectedPath(target);
        void fetchFile(target);
      } else if (pathPrompt.fromPath) {
        await renameFile(assetId, pathPrompt.fromPath, target);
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

  return {
    selectedPath,
    setSelectedPath,
    fileInfo,
    baselineContent,
    draftContent,
    setDraftContent,
    loading,
    isBinary,
    dirty,
    saving,
    deleting,
    deleteTarget,
    setDeleteTarget,
    error,
    setError,
    aiProposed,
    setAiProposed,
    pathPrompt,
    setPathPrompt,
    fetchFile,
    handleSelectFile,
    handleSave,
    handleConfirmDelete,
    handleConfirmPathPrompt,
  };
}
