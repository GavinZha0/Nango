import { useCallback, useMemo } from "react";
import { validateSkillStandard, type SkillDefinition } from "@nango/shared";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Database,
  FileWarning,
  RotateCcw,
  Save,
  Terminal,
  Trash2,
} from "lucide-react";
import { useFolderAssetEditor } from "../../hooks/useFolderAssetEditor";
import { api, type SkillFileDto } from "../../lib/api";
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

const INITIAL_SKILL_FILE: SkillFileDto = {
  path: "SKILL.md",
  content: DEFAULT_SKILL_TEMPLATE,
  encoding: "utf8",
  size: DEFAULT_SKILL_TEMPLATE.length,
};

function parseSkillDraftForValidation(rawMd: string): {
  name: string;
  description: string;
  body: string;
} {
  const fmMatch = rawMd.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!fmMatch) return { name: "", description: "", body: rawMd };
  const fm = fmMatch[1] ?? "";
  const readField = (key: string) => {
    const m = fm.match(new RegExp(`^${key}:\\s*(.+?)\\s*$`, "m"));
    return m?.[1] ? m[1].replace(/^['"]|['"]$/g, "").trim() : "";
  };
  return {
    name: readField("name"),
    description: readField("description"),
    body: (fmMatch[2] ?? "").trim(),
  };
}

export function SkillEditor({ skillId, skill }: SkillEditorProps) {
  const workspace = useWorkbenchStore((s) => s.workspace);
  const setSection = useWorkbenchStore((s) => s.setSection);
  const selectItem = useWorkbenchStore((s) => s.selectItem);
  const isNew = !skillId || !skill;
  const existingIds = useMemo(
    () => new Set((workspace?.skills ?? []).map((s) => s.id)),
    [workspace?.skills],
  );

  const readFile = useCallback(async (id: string, relPath: string) => {
    const { file } = await api.readSkillFile(id, relPath);
    return file;
  }, []);
  const writeFile = useCallback(async (id: string, relPath: string, content: string) => {
    await api.writeSkillFile(id, relPath, content);
  }, []);
  const renameFile = useCallback(async (id: string, fromPath: string, toPath: string) => {
    await api.renameSkillFile(id, fromPath, toPath);
  }, []);
  const deleteAsset = useCallback(async (id: string) => {
    await api.deleteSkill(id);
  }, []);
  const deleteFile = useCallback(async (id: string, relPath: string) => {
    await api.deleteSkillFile(id, relPath);
  }, []);

  const editor = useFolderAssetEditor<SkillFileDto>({
    resourceType: "skill",
    assetLabel: "skill",
    assetId: skillId,
    isNew,
    primaryFile: "SKILL.md",
    initialFile: INITIAL_SKILL_FILE,
    defaultTemplate: DEFAULT_SKILL_TEMPLATE,
    existingIds,
    readFile,
    writeFile,
    renameFile,
    deleteAsset,
    deleteFile,
    applyCoeditPatch: (patch, { selectedPath, setDraftContent }) => {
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
      return applied;
    },
  });

  const helperFiles = skill?.files ?? [];

  const validationIssues = useMemo(() => {
    if (editor.selectedPath === "SKILL.md" && !editor.loading) {
      const parsed = parseSkillDraftForValidation(editor.draftContent);
      return validateSkillStandard({
        id: isNew ? undefined : (skillId ?? undefined),
        ...parsed,
      });
    }
    if (!skill) return [];
    return validateSkillStandard({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      body: skill.body,
    });
  }, [editor.selectedPath, editor.loading, editor.draftContent, isNew, skillId, skill]);

  const agents = workspace?.agents;
  const boundAgents = useMemo(() => {
    if (!skill || !agents) return [];
    return agents.filter((a) => a.skills.includes(skill.id) || a.skills.includes(skill.name));
  }, [skill, agents]);

  const sshCount = skill?.scriptsOnSsh.length ?? 0;
  const dbCount = skill?.scriptsOnDb.length ?? 0;

  return (
    <main className="flex min-w-0 flex-1 overflow-hidden">
      {/* Left column: Skill file tree (1:4 with editor) */}
      <div className="min-w-[180px] flex-[1] overflow-hidden">
        <SkillFileTree
          files={helperFiles}
          selected={editor.selectedPath}
          onSelect={editor.handleSelectFile}
          readOnly={isNew}
          scriptsOnSsh={skill?.scriptsOnSsh}
          scriptsOnDb={skill?.scriptsOnDb}
          dirtyPath={editor.dirty ? editor.selectedPath : null}
          onAdd={(folder) =>
            editor.setPathPrompt({
              mode: "add",
              value: folder ? `${folder}/` : "references/",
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

      {/* Right column: Document editor */}
      <div className="flex min-w-0 flex-[4] flex-col overflow-hidden">
        <div className="flex h-10 flex-shrink-0 items-center justify-between gap-3 border-b border-border px-4">
          <div className="flex min-w-0 items-center">
            <span className="truncate font-mono text-xs font-medium text-foreground">
              {editor.selectedPath}
            </span>
          </div>

          <div className="flex flex-shrink-0 items-center gap-1.5">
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
              disabled={!editor.dirty || editor.saving || editor.isBinary}
              onClick={() => void editor.handleSave()}
              className={`flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition disabled:opacity-40 ${
                editor.dirty
                  ? "bg-amber-500 text-black hover:bg-amber-400"
                  : "bg-secondary text-secondary-foreground"
              }`}
            >
              <Save className="h-3 w-3" />
              <span>{editor.saving ? "Saving…" : "Save"}</span>
            </button>
            {!isNew && (
              <button
                type="button"
                onClick={() => editor.setDeleteTarget({ kind: "asset" })}
                title="Delete skill"
                className="rounded-md border border-border p-1 text-muted-foreground hover:border-destructive/50 hover:text-destructive"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        {!editor.loading && (
          <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-4 py-1.5 text-[11px]">
            {validationIssues.length === 0 ? (
              <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 font-medium text-emerald-500">
                <CheckCircle2 className="h-3 w-3" /> Spec OK
              </span>
            ) : (
              validationIssues.map((issue) => (
                <span
                  key={`${issue.field}:${issue.message}`}
                  title={issue.message}
                  className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium ${
                    issue.level === "error"
                      ? "bg-destructive/15 text-destructive"
                      : "bg-amber-500/15 text-amber-500"
                  }`}
                >
                  <AlertTriangle className="h-3 w-3 shrink-0" />
                  <span className="max-w-xs truncate">{issue.message}</span>
                </span>
              ))
            )}

            {sshCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded bg-sky-500/15 px-1.5 py-0.5 font-medium text-sky-400">
                <Terminal className="h-3 w-3" /> SSH · {sshCount}
              </span>
            )}
            {dbCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded bg-violet-500/15 px-1.5 py-0.5 font-medium text-violet-400">
                <Database className="h-3 w-3" /> DB · {dbCount}
              </span>
            )}

            {!isNew && (
              <div className="ml-auto flex flex-wrap items-center gap-1 text-muted-foreground">
                <Bot className="h-3 w-3" />
                {boundAgents.length === 0 ? (
                  <span>Unbound</span>
                ) : (
                  boundAgents.map((agent) => (
                    <button
                      key={agent.id}
                      type="button"
                      onClick={() => {
                        setSection("agents");
                        selectItem(agent.id);
                      }}
                      className="rounded border border-border bg-background px-1.5 py-0.5 text-[10px] text-foreground transition hover:border-primary/60 hover:bg-accent"
                    >
                      {agent.name}
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        )}

        {editor.pathPrompt && (
          <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-4 py-2 text-xs">
            <span className="text-muted-foreground">
              {editor.pathPrompt.mode === "add"
                ? "New file path:"
                : `Rename ${editor.pathPrompt.fromPath} to:`}
            </span>
            <input
              autoFocus
              value={editor.pathPrompt.value}
              onChange={(e) =>
                editor.setPathPrompt({ ...editor.pathPrompt!, value: e.target.value })
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") void editor.handleConfirmPathPrompt();
                if (e.key === "Escape") editor.setPathPrompt(null);
              }}
              placeholder="references/guide.md"
              className="min-w-0 flex-1 rounded border border-input bg-background px-2 py-1 font-mono text-xs outline-none"
            />
            <button
              type="button"
              onClick={() => void editor.handleConfirmPathPrompt()}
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
          ) : editor.isBinary ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-border bg-card p-6 text-center text-xs text-muted-foreground">
              <FileWarning className="h-6 w-6" />
              <div className="font-medium text-foreground">
                Binary file ({editor.fileInfo?.size ?? 0} bytes)
              </div>
              <p>Binary assets cannot be edited inline.</p>
            </div>
          ) : (
            <textarea
              value={editor.draftContent}
              onChange={(e) => editor.setDraftContent(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  if (editor.dirty && !editor.saving) void editor.handleSave();
                }
              }}
              spellCheck={false}
              className="h-full w-full flex-1 resize-none rounded-lg border border-border bg-card p-3 font-mono text-xs leading-relaxed outline-none focus:border-primary/60"
            />
          )}
        </div>
      </div>

      <DeleteConfirmDialog
        open={Boolean(editor.deleteTarget)}
        title={editor.deleteTarget?.kind === "asset" ? "Delete skill" : "Delete file"}
        description={
          editor.deleteTarget?.kind === "asset" ? (
            <>
              Permanently delete <strong>{skill?.name ?? skillId}</strong> and all its files? This
              cannot be undone.
            </>
          ) : (
            <>
              Permanently delete <strong>{editor.deleteTarget?.path}</strong>? This cannot be
              undone.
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
