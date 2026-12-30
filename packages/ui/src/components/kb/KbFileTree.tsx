import {
  Archive,
  BookOpen,
  FileText,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  Images,
} from "lucide-react";
import { AssetFileTree } from "../shared/AssetFileTree";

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

function isImagePath(path: string): boolean {
  return /\.(png|jpe?g|webp|gif|svg)$/i.test(path);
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
  return (
    <AssetFileTree
      pinnedFile={indexFile}
      pinnedIcon={BookOpen}
      files={files}
      selected={selected}
      onSelect={onSelect}
      readOnly={readOnly}
      addRootTitle="New page"
      addInDirTitle={(dir) => `Add page in ${dir}/`}
      canAddInDir={(dir) => dir !== "assets" && dir !== "_sources"}
      topLevelDirRank={(dir) => (dir === "assets" ? 1 : dir === "_sources" ? 2 : 0)}
      getDirIcon={(dir, expanded) => {
        if (dir === "assets") return { icon: Images, className: "text-emerald-400" };
        if (dir === "_sources") return { icon: Archive, className: "text-amber-400" };
        return { icon: expanded ? FolderOpen : Folder, className: "text-muted-foreground" };
      }}
      getFileIcon={(filePath) =>
        isImagePath(filePath)
          ? { icon: ImageIcon, className: "text-emerald-400" }
          : { icon: FileText, className: "text-muted-foreground" }
      }
      onAdd={onAdd}
      onRename={onRename}
      onDelete={onDelete}
      dirtyPath={dirtyPath}
    />
  );
}
