import { useMemo } from "react";
import { AlertTriangle, Database, FileCode2, FileText, Terminal } from "lucide-react";
import { AssetFileTree } from "../shared/AssetFileTree";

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

  return (
    <AssetFileTree
      pinnedFile="SKILL.md"
      pinnedIcon={FileText}
      files={files}
      selected={selected}
      onSelect={onSelect}
      readOnly={readOnly}
      addRootTitle="New file"
      addInDirTitle={(dir) => `Add file in ${dir}/`}
      getFileIcon={(filePath) => {
        if (sshSet.has(filePath)) return { icon: Terminal, className: "text-sky-400" };
        if (dbSet.has(filePath)) return { icon: Database, className: "text-emerald-400" };
        if (isScriptFile(filePath)) return { icon: FileCode2, className: "text-muted-foreground" };
        return { icon: FileText, className: "text-muted-foreground" };
      }}
      onAdd={onAdd}
      onRename={onRename}
      onDelete={onDelete}
      dirtyPath={dirtyPath}
      footer={
        missingScripts.length > 0 ? (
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
        ) : undefined
      }
    />
  );
}
