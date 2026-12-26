import { useMemo, useState } from "react";
import { alphabeticCompare } from "@nango/shared";
import {
  Archive,
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  Images,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";

export interface KbFileTreeProps {
  indexFile: string;
  files: string[];
  selected: string;
  onSelect: (path: string) => void;
  readOnly?: boolean;
  onAdd?: (defaultFolder?: string) => void;
  onRename?: (path: string) => void;
  onDelete?: (path: string) => void;
  dirtyPath?: string | null;
}

interface TreeNode {
  name: string;
  path: string;
  isDir: boolean;
  fileCount: number;
  children: TreeNode[];
}

function isImagePath(path: string): boolean {
  return /\.(png|jpe?g|webp|gif|svg)$/i.test(path);
}

function buildTree(paths: string[], indexFile: string): TreeNode[] {
  const root: TreeNode[] = [];
  const dirMap = new Map<string, TreeNode>();

  for (const rawPath of paths) {
    const clean = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!clean || clean === indexFile) continue;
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

  const sortNodes = (nodes: TreeNode[], isTopLevel: boolean): TreeNode[] => {
    nodes.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      if (isTopLevel && a.isDir && b.isDir) {
        const rank = (p: string) => (p === "assets" ? 1 : p === "_sources" ? 2 : 0);
        const diff = rank(a.path) - rank(b.path);
        if (diff !== 0) return diff;
      }
      return alphabeticCompare(a.name, b.name);
    });
    for (const n of nodes) {
      if (n.isDir) sortNodes(n.children, false);
    }
    return nodes;
  };

  return sortNodes(root, true);
}

export function KbFileTree({
  indexFile,
  files,
  selected,
  onSelect,
  readOnly = false,
  onAdd,
  onRename,
  onDelete,
  dirtyPath = null,
}: KbFileTreeProps) {
  // All folders collapsed by default (mirrors SkillFileTree).
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const tree = useMemo(() => buildTree(files, indexFile), [files, indexFile]);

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
      const isAssetsDir = node.path === "assets";
      const isSourcesDir = node.path === "_sources";
      const DirIcon = isAssetsDir
        ? Images
        : isSourcesDir
          ? Archive
          : isExpanded
            ? FolderOpen
            : Folder;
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
              <DirIcon
                className={`h-3.5 w-3.5 flex-shrink-0 ${
                  isAssetsDir
                    ? "text-emerald-400"
                    : isSourcesDir
                      ? "text-amber-400"
                      : "text-muted-foreground"
                }`}
              />
              <span className="truncate font-medium">{node.name}</span>
              <span className="ml-auto flex-shrink-0 text-[10px] text-muted-foreground/80">
                {node.fileCount}
              </span>
            </button>
            {!readOnly && onAdd && !isAssetsDir && !isSourcesDir && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onAdd(node.path);
                }}
                title={`Add page in ${node.path}/`}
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
    const isImg = isImagePath(node.path);
    const FileIcon = isImg ? ImageIcon : FileText;

    return (
      <div
        key={node.path}
        style={{ paddingLeft: padLeft + 14 }}
        className={`group flex items-center gap-1 rounded px-1.5 py-1 text-xs transition ${
          isSelected
            ? "bg-accent font-medium text-foreground"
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
              isImg ? "text-emerald-400" : "text-muted-foreground"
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
            title="New page"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="flex-1 space-y-0.5 overflow-y-auto p-1.5">
        <button
          type="button"
          onClick={() => onSelect(indexFile)}
          className={`flex w-full items-center gap-1.5 rounded px-2.5 py-1.5 text-left text-xs transition ${
            selected === indexFile
              ? "bg-accent font-medium text-foreground"
              : "text-foreground/90 hover:bg-accent/50"
          }`}
        >
          <BookOpen className="h-3.5 w-3.5 flex-shrink-0 text-primary" />
          <span className="truncate">{indexFile}</span>
          {dirtyPath === indexFile && (
            <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-amber-400" title="Unsaved" />
          )}
        </button>

        {tree.length > 0 && <div className="my-1 border-t border-border/60" />}

        {tree.map((node) => renderNode(node, 0))}
      </div>
    </div>
  );
}
