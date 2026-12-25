import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Database,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  Pencil,
  Plus,
  Terminal,
  Trash2,
} from "lucide-react";

export interface SkillFileTreeProps {
  files: string[];
  selected: string;
  onSelect: (path: string) => void;
  readOnly?: boolean;
  onAdd?: (defaultFolder?: string) => void;
  onRename?: (path: string) => void;
  onDelete?: (path: string) => void;
  scriptsOnSsh?: string[];
  scriptsOnDb?: string[];
  dirtyPath?: string | null;
}

interface TreeNode {
  name: string;
  path: string;
  isDir: boolean;
  fileCount: number;
  children: TreeNode[];
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function buildTree(paths: string[]): TreeNode[] {
  const root: TreeNode[] = [];
  const dirMap = new Map<string, TreeNode>();

  for (const rawPath of paths) {
    const clean = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!clean || clean === "SKILL.md") continue;
    const parts = clean.split("/");
    let currentList = root;
    let acc = "";

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      acc = acc ? `${acc}/${part}` : part;
      const isDir = i < parts.length - 1;
      if (isDir) {
        let dirNode = dirMap.get(acc);
        if (!dirNode) {
          dirNode = { name: part, path: acc, isDir: true, fileCount: 0, children: [] };
          dirMap.set(acc, dirNode);
          currentList.push(dirNode);
        }
        dirNode.fileCount += 1;
        currentList = dirNode.children;
      } else {
        currentList.push({ name: part, path: acc, isDir: false, fileCount: 1, children: [] });
      }
    }
  }

  const sortNodes = (nodes: TreeNode[]): TreeNode[] => {
    nodes.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return collator.compare(a.name, b.name);
    });
    for (const n of nodes) {
      if (n.isDir) sortNodes(n.children);
    }
    return nodes;
  };

  return sortNodes(root);
}

function isScriptFile(path: string): boolean {
  return /\.(sh|bash|py|js|ts|mjs|sql|ps1|rb)$/i.test(path);
}

export function SkillFileTree({
  files,
  selected,
  onSelect,
  readOnly = false,
  onAdd,
  onRename,
  onDelete,
  scriptsOnSsh = [],
  scriptsOnDb = [],
  dirtyPath = null,
}: SkillFileTreeProps) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const tree = useMemo(() => buildTree(files), [files]);
  const fileSet = useMemo(() => new Set(files), [files]);
  const sshSet = useMemo(() => new Set(scriptsOnSsh), [scriptsOnSsh]);
  const dbSet = useMemo(() => new Set(scriptsOnDb), [scriptsOnDb]);

  const missingScripts = useMemo(() => {
    const missing: Array<{ path: string; target: "SSH" | "DB" }> = [];
    for (const p of scriptsOnSsh) {
      if (!fileSet.has(p)) missing.push({ path: p, target: "SSH" });
    }
    for (const p of scriptsOnDb) {
      if (!fileSet.has(p)) missing.push({ path: p, target: "DB" });
    }
    return missing;
  }, [scriptsOnSsh, scriptsOnDb, fileSet]);

  function toggleDir(dirPath: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }

  function renderNode(node: TreeNode, depth: number) {
    const padLeft = 10 + depth * 14;
    if (node.isDir) {
      const isExpanded = expanded.has(node.path);
      return (
        <div key={node.path}>
          <div
            style={{ paddingLeft: padLeft }}
            className="group flex items-center gap-1 rounded px-1.5 py-1 text-xs text-muted-foreground hover:bg-accent/50 hover:text-foreground"
          >
            <button
              type="button"
              onClick={() => toggleDir(node.path)}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            >
              {isExpanded ? (
                <ChevronDown className="h-3 w-3 flex-shrink-0" />
              ) : (
                <ChevronRight className="h-3 w-3 flex-shrink-0" />
              )}
              {isExpanded ? (
                <FolderOpen className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
              ) : (
                <Folder className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
              )}
              <span className="truncate font-medium">{node.name}</span>
              <span className="ml-auto flex-shrink-0 text-[10px] text-muted-foreground/80">
                {node.fileCount}
              </span>
            </button>
            {!readOnly && onAdd && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onAdd(node.path);
                }}
                title={`Add file in ${node.path}/`}
                className="hidden rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground group-hover:inline-flex"
              >
                <Plus className="h-3 w-3" />
              </button>
            )}
          </div>
          {isExpanded && node.children.map((child) => renderNode(child, depth + 1))}
        </div>
      );
    }

    const isSelected = selected === node.path;
    const isDirty = dirtyPath === node.path;
    const isSsh = sshSet.has(node.path);
    const isDb = dbSet.has(node.path);

    const FileIcon = isSsh
      ? Terminal
      : isDb
        ? Database
        : isScriptFile(node.path)
          ? FileCode2
          : FileText;

    return (
      <div
        key={node.path}
        style={{ paddingLeft: padLeft + 14 }}
        className={`group flex items-center gap-1 rounded px-1.5 py-1 text-xs transition ${
          isSelected
            ? "bg-accent text-foreground font-medium"
            : "text-foreground/85 hover:bg-accent/50"
        }`}
      >
        <button
          type="button"
          onClick={() => onSelect(node.path)}
          title={node.path}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <FileIcon
            className={`h-3.5 w-3.5 flex-shrink-0 ${
              isSsh ? "text-sky-400" : isDb ? "text-emerald-400" : "text-muted-foreground"
            }`}
          />
          <span className="truncate">{node.name}</span>
          {isDirty && (
            <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-amber-400" title="Unsaved" />
          )}
        </button>

        {!readOnly && (onRename || onDelete) && (
          <div className="hidden items-center gap-0.5 group-hover:flex">
            {onRename && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRename(node.path);
                }}
                title="Rename"
                className="rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
              >
                <Pencil className="h-3 w-3" />
              </button>
            )}
            {onDelete && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete(node.path);
                }}
                title="Delete"
                className="rounded p-0.5 text-muted-foreground hover:bg-background hover:text-destructive"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col border-r border-border bg-panel/40">
      <div className="flex h-10 items-center justify-between border-b border-border px-3">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Files
        </span>
        {!readOnly && onAdd && (
          <button
            type="button"
            onClick={() => onAdd()}
            title="New file"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
        {/* SKILL.md is always pinned at the top */}
        <button
          type="button"
          onClick={() => onSelect("SKILL.md")}
          className={`flex w-full items-center gap-1.5 rounded px-2.5 py-1.5 text-left text-xs transition ${
            selected === "SKILL.md"
              ? "bg-accent font-medium text-foreground"
              : "text-foreground/90 hover:bg-accent/50"
          }`}
        >
          <FileText className="h-3.5 w-3.5 flex-shrink-0 text-primary" />
          <span className="truncate">SKILL.md</span>
          {dirtyPath === "SKILL.md" && (
            <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-amber-400" title="Unsaved" />
          )}
        </button>

        {tree.length > 0 && <div className="my-1 border-t border-border/60" />}

        {tree.map((node) => renderNode(node, 0))}

        {missingScripts.length > 0 && (
          <div className="mt-2 rounded border border-destructive/40 bg-destructive/10 p-2 text-[11px] text-destructive">
            <div className="flex items-center gap-1 font-medium">
              <AlertTriangle className="h-3 w-3 flex-shrink-0" />
              <span>Missing declared scripts</span>
            </div>
            <ul className="mt-1 space-y-0.5 font-mono text-[10px]">
              {missingScripts.map((m) => (
                <li key={`${m.target}:${m.path}`} className="truncate" title={m.path}>
                  [{m.target}] {m.path}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
