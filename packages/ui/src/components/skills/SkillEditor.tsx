import { useCallback, useEffect, useRef, useState } from "react";
import type { SkillDefinition } from "@nango/shared";
import { FileWarning, RotateCcw, Save, Trash2 } from "lucide-react";
import { api, type SkillFileDto } from "../../lib/api";
import { sanitizeDraft, useCoeditingStore } from "../../store/coediting";
import { useWorkbenchStore } from "../../store/workbench";
import { DeleteConfirmDialog } from "../DeleteConfirmDialog";
import { SkillFileTree } from "./SkillFileTree";

interface SkillEditorProps {
  skillId?: string | null;
  skill?: SkillDefinition;
}

const DEFAULT_SKILL_TEMPLATE = `---
name: my-skill
description: Describe when and how the agent should use this skill.
version: 1.0.0
---

# My Skill

Write clear, concise instructions for the agent.
`;

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;

function extractSkillName(rawMd: string): string | null {
  const fmMatch = rawMd.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return null;
  const nameMatch = fmMatch[1]?.match(/^name:\s*(.+?)\s*$/m);
  if (!nameMatch?.[1]) return null;
  return nameMatch[1].replace(/^['"]|['"]$/g, "").trim() || null;
}

function slugifySkillId(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}

export function SkillEditor({ skillId, skill }: SkillEditorProps) {
  const { workspace, refreshWorkspace, selectItem } = useWorkbenchStore();
  const registerEditor = useCoeditingStore((s) => s.registerEditor);
  const unregisterEditor = useCoeditingStore((s) => s.unregisterEditor);
  const setWorkspaceContext = useCoeditingStore((s) => s.setWorkspaceContext);

  const isNew = !skillId || !skill;
  const [selectedPath, setSelectedPath] = useState("SKILL.md");
  const [loadedPath, setLoadedPath] = useState<string | null>(isNew ? "SKILL.md" : null);
  const [fileInfo, setFileInfo] = useState<SkillFileDto | null>(() =>
    isNew
      ? {
          path: "SKILL.md",
          content: DEFAULT_SKILL_TEMPLATE,
          encoding: "utf8",
          size: DEFAULT_SKILL_TEMPLATE.length,
        }
      : null,
  );
  const [baselineContent, setBaselineContent] = useState<string>(() =>
    isNew ? DEFAULT_SKILL_TEMPLATE : "",
  );
  const [draftContent, setDraftContent] = useState<string>(() =>
    isNew ? DEFAULT_SKILL_TEMPLATE : "",
  );
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<
    { kind: "skill" } | { kind: "file"; path: string } | null
  >(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aiProposed, setAiProposed] = useState(false);

  const [pathPrompt, setPathPrompt] = useState<{
    mode: "add" | "rename";
    fromPath?: string;
    value: string;
  } | null>(null);

  const baselineRef = useRef(baselineContent);
  useEffect(() => {
    baselineRef.current = baselineContent;
  }, [baselineContent]);

  const loading = !isNew && loadedPath !== selectedPath;
  const dirty = isNew || (fileInfo?.encoding === "utf8" && draftContent !== baselineContent);

  const fetchFile = useCallback(
    async (relPath: string) => {
      if (!skillId) return;
      try {
        const { file } = await api.readSkillFile(skillId, relPath);
        setError(null);
        setFileInfo(file);
        setBaselineContent(file.content);
        setDraftContent(file.content);
        setLoadedPath(relPath);
        setAiProposed(false);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to read file");
        setLoadedPath(relPath);
      }
    },
    [skillId],
  );

  // Initial load for existing skills
  useEffect(() => {
    if (isNew || !skillId) return;
    let cancelled = false;
    api
      .readSkillFile(skillId, "SKILL.md")
      .then(({ file }) => {
        if (cancelled) return;
        setError(null);
        setFileInfo(file);
        setBaselineContent(file.content);
        setDraftContent(file.content);
        setLoadedPath("SKILL.md");
        setAiProposed(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Failed to read file");
        setLoadedPath("SKILL.md");
      });
    return () => {
      cancelled = true;
    };
  }, [isNew, skillId]);

  // Co-editing registration
  const editorKey = skillId ?? "__new__";
  useEffect(() => {
    const instanceId = `skill:${editorKey}`;
    registerEditor({
      instanceId,
      resourceType: "skill",
      resourceId: editorKey,
      applyDraft: (patch) => {
        if (selectedPath !== "SKILL.md") return [];
        const applied: string[] = [];
        if (typeof patch.content === "string") {
          setDraftContent(patch.content);
          applied.push("content");
        } else if (typeof patch.body === "string") {
          setDraftContent((prev) => {
            const match = prev.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n*)/);
            return match ? `${match[1]}${patch.body as string}\n` : (patch.body as string);
          });
          applied.push("body");
        }
        if (applied.length > 0) setAiProposed(true);
        return applied;
      },
      discardDraft: () => {
        setDraftContent(baselineRef.current);
        setAiProposed(false);
      },
    });
    return () => unregisterEditor(instanceId);
  }, [editorKey, selectedPath, registerEditor, unregisterEditor]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setWorkspaceContext({
        view: "skill-editor",
        resourceType: "skill",
        resourceId: editorKey,
        draft: sanitizeDraft({ path: selectedPath, content: draftContent }),
      });
    }, 150);
    return () => clearTimeout(timer);
  }, [editorKey, selectedPath, draftContent, setWorkspaceContext]);

  function handleSelectFile(nextPath: string) {
    if (nextPath === selectedPath) return;
    if (dirty && !window.confirm(`Discard unsaved changes to ${selectedPath}?`)) {
      return;
    }
    setSelectedPath(nextPath);
    if (!isNew) {
      void fetchFile(nextPath);
    }
  }

  async function handleSave() {
    setError(null);
    let targetId = skillId ?? "";
    if (isNew) {
      const rawName = extractSkillName(draftContent);
      if (!rawName) {
        setError("Set a valid `name` in SKILL.md frontmatter before saving.");
        return;
      }
      targetId = slugifySkillId(rawName);
      if (!SAFE_ID.test(targetId)) {
        setError(
          "Frontmatter `name` must contain ASCII letters or numbers to derive a skill directory ID.",
        );
        return;
      }
      if (workspace?.skills.some((s) => s.id === targetId)) {
        setError(`Skill "${targetId}" already exists. Choose a different name in frontmatter.`);
        return;
      }
    }

    setSaving(true);
    try {
      await api.writeSkillFile(targetId, selectedPath, draftContent);
      setBaselineContent(draftContent);
      setAiProposed(false);
      await refreshWorkspace();
      if (isNew) {
        selectItem(targetId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save file");
    } finally {
      setSaving(false);
    }
  }

  function handleDeleteSkill() {
    if (!skillId) return;
    setDeleteTarget({ kind: "skill" });
  }

  async function handleConfirmDelete() {
    if (!skillId || !deleteTarget) return;
    setDeleting(true);
    setError(null);
    try {
      if (deleteTarget.kind === "skill") {
        await api.deleteSkill(skillId);
        setDeleteTarget(null);
        await refreshWorkspace();
        selectItem(null);
      } else {
        await api.deleteSkillFile(skillId, deleteTarget.path);
        setDeleteTarget(null);
        await refreshWorkspace();
        if (selectedPath === deleteTarget.path) {
          setSelectedPath("SKILL.md");
          void fetchFile("SKILL.md");
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete");
    } finally {
      setDeleting(false);
    }
  }

  async function handleConfirmPathPrompt() {
    if (!pathPrompt || !skillId) return;
    const target = pathPrompt.value.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!target || target === "SKILL.md") {
      setPathPrompt(null);
      return;
    }
    setError(null);
    try {
      if (pathPrompt.mode === "add") {
        await api.writeSkillFile(skillId, target, "");
        await refreshWorkspace();
        setPathPrompt(null);
        setSelectedPath(target);
        void fetchFile(target);
      } else if (pathPrompt.fromPath) {
        await api.renameSkillFile(skillId, pathPrompt.fromPath, target);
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

  function handleDeleteHelperFile(relPath: string) {
    if (!skillId) return;
    setDeleteTarget({ kind: "file", path: relPath });
  }

  const helperFiles = skill?.files ?? [];

  return (
    <main className="flex min-w-0 flex-1 overflow-hidden">
      {/* Left column: Skill file tree (1:4 with editor) */}
      <div className="min-w-[180px] flex-[1] overflow-hidden">
        <SkillFileTree
          files={helperFiles}
          selected={selectedPath}
          onSelect={handleSelectFile}
          readOnly={isNew}
          scriptsOnSsh={skill?.scriptsOnSsh}
          scriptsOnDb={skill?.scriptsOnDb}
          dirtyPath={dirty ? selectedPath : null}
          onAdd={(folder) =>
            setPathPrompt({
              mode: "add",
              value: folder ? `${folder}/` : "references/",
            })
          }
          onRename={(fromPath) =>
            setPathPrompt({
              mode: "rename",
              fromPath,
              value: fromPath,
            })
          }
          onDelete={(relPath) => void handleDeleteHelperFile(relPath)}
        />
      </div>

      {/* Right column: Document editor */}
      <div className="flex min-w-0 flex-[4] flex-col overflow-hidden">
        <div className="flex h-10 flex-shrink-0 items-center justify-between gap-3 border-b border-border px-4">
          <div className="flex min-w-0 items-center">
            <span className="truncate font-mono text-xs font-medium text-foreground">
              {selectedPath}
            </span>
          </div>

          <div className="flex flex-shrink-0 items-center gap-1.5">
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
              disabled={!dirty || saving || fileInfo?.encoding === "base64"}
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
                onClick={() => void handleDeleteSkill()}
                title="Delete skill"
                className="rounded-md border border-border p-1 text-muted-foreground hover:border-destructive/50 hover:text-destructive"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        {pathPrompt && (
          <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-4 py-2 text-xs">
            <span className="text-muted-foreground">
              {pathPrompt.mode === "add" ? "New file path:" : `Rename ${pathPrompt.fromPath} to:`}
            </span>
            <input
              autoFocus
              value={pathPrompt.value}
              onChange={(e) => setPathPrompt({ ...pathPrompt, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleConfirmPathPrompt();
                if (e.key === "Escape") setPathPrompt(null);
              }}
              placeholder="references/guide.md"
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
          ) : fileInfo?.encoding === "base64" ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-border bg-card p-6 text-center text-xs text-muted-foreground">
              <FileWarning className="h-6 w-6" />
              <div className="font-medium text-foreground">Binary file ({fileInfo.size} bytes)</div>
              <p>Binary assets cannot be edited inline.</p>
            </div>
          ) : (
            <textarea
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  if (dirty && !saving) void handleSave();
                }
              }}
              spellCheck={false}
              className="h-full w-full flex-1 resize-none rounded-lg border border-border bg-card p-3 font-mono text-xs leading-relaxed outline-none focus:border-primary/60"
            />
          )}
        </div>
      </div>

      <DeleteConfirmDialog
        open={Boolean(deleteTarget)}
        title={deleteTarget?.kind === "skill" ? "Delete skill" : "Delete file"}
        description={
          deleteTarget?.kind === "skill" ? (
            <>
              Permanently delete <strong>{skill?.name ?? skillId}</strong> and all its files? This
              cannot be undone.
            </>
          ) : (
            <>
              Permanently delete <strong>{deleteTarget?.path}</strong>? This cannot be undone.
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
