"use client";

import { useState } from "react";
import { FolderOpen, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  defaultLabelForPath,
  parseExtraRoots,
  validateExtraRootsJson,
  type ExtraRootAccess,
  type HostFileExtraRoot,
} from "@/lib/host-files/extra-roots";

interface HostExtraRootsEditorProps {
  value: string;
  onSave: (nextJson: string) => Promise<void>;
}

interface DesktopWindow extends Window {
  nangoDesktop?: {
    selectFolder?: (options?: {
      title?: string;
      defaultPath?: string;
    }) => Promise<string | null>;
  };
}

export function HostExtraRootsEditor({ value, onSave }: HostExtraRootsEditorProps) {
  const roots = parseExtraRoots(value);
  const [addingManual, setAddingManual] = useState(false);
  const [draftPath, setDraftPath] = useState("");
  const [draftLabel, setDraftLabel] = useState("");
  const [draftAccess, setDraftAccess] = useState<ExtraRootAccess>("ro");
  const [saving, setSaving] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const canBrowseFolder =
    typeof window !== "undefined" &&
    typeof (window as DesktopWindow).nangoDesktop?.selectFolder === "function";

  const commitRoots = async (next: HostFileExtraRoot[]): Promise<boolean> => {
    setLocalError(null);
    const check = validateExtraRootsJson(JSON.stringify(next));
    if (!check.ok) {
      setLocalError(check.message);
      return false;
    }
    setSaving(true);
    try {
      await onSave(check.canonicalJson);
      return true;
    } finally {
      setSaving(false);
    }
  };

  const handleBrowseAdd = async (): Promise<void> => {
    const picker = (window as DesktopWindow).nangoDesktop?.selectFolder;
    if (!picker) return;
    const selected = await picker({ title: "Add Extra Workspace Folder" });
    if (!selected || selected.trim().length === 0) return;
    const label = defaultLabelForPath(selected);
    const next: HostFileExtraRoot[] = [
      ...roots,
      { path: selected.trim(), access: "ro", ...(label ? { label } : {}) },
    ];
    await commitRoots(next);
  };

  const handleManualAdd = async (): Promise<void> => {
    const trimmedPath = draftPath.trim();
    if (!trimmedPath) return;
    const label = draftLabel.trim() || defaultLabelForPath(trimmedPath);
    const next: HostFileExtraRoot[] = [
      ...roots,
      { path: trimmedPath, access: draftAccess, ...(label ? { label } : {}) },
    ];
    const ok = await commitRoots(next);
    if (ok) {
      setDraftPath("");
      setDraftLabel("");
      setDraftAccess("ro");
      setAddingManual(false);
    }
  };

  const handleToggleAccess = async (index: number): Promise<void> => {
    const next = roots.map((item, idx) =>
      idx === index
        ? { ...item, access: (item.access === "rw" ? "ro" : "rw") as ExtraRootAccess }
        : item,
    );
    await commitRoots(next);
  };

  const handleRemove = async (index: number): Promise<void> => {
    const next = roots.filter((_, idx) => idx !== index);
    await commitRoots(next);
  };

  return (
    <div className="space-y-2" data-testid="host-extra-roots-editor">
      {roots.length === 0 ? (
        <span className="text-xs text-muted-foreground">No extra workspaces</span>
      ) : (
        <div className="space-y-1.5">
          {roots.map((item, idx) => (
            <div
              key={`${item.path}-${idx}`}
              className="flex flex-wrap items-center gap-1.5 rounded border border-border/60 bg-muted/30 px-2 py-1"
            >
              {item.label ? (
                <Badge variant="outline" className="h-5 px-1.5 text-[10px] font-medium">
                  {item.label}
                </Badge>
              ) : null}
              <code className="max-w-[320px] truncate text-xs font-mono" title={item.path}>
                {item.path}
              </code>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleToggleAccess(idx)}
                title="Click to toggle read-only (RO) / read-write (RW)"
                className={`ml-auto rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide transition-colors ${
                  item.access === "rw"
                    ? "bg-emerald-500/15 text-emerald-600 hover:bg-emerald-500/25 dark:text-emerald-400"
                    : "bg-amber-500/15 text-amber-600 hover:bg-amber-500/25 dark:text-amber-400"
                }`}
              >
                {item.access}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleRemove(idx)}
                className="rounded p-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                aria-label={`Remove ${item.path}`}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {addingManual ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Input
            className="h-7 w-52 font-mono text-xs"
            placeholder="Absolute folder path"
            value={draftPath}
            onChange={(e) => setDraftPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleManualAdd();
              if (e.key === "Escape") {
                setAddingManual(false);
                setLocalError(null);
              }
            }}
            disabled={saving}
            autoFocus
          />
          <Input
            className="h-7 w-28 text-xs"
            placeholder="Label (opt.)"
            value={draftLabel}
            onChange={(e) => setDraftLabel(e.target.value)}
            disabled={saving}
          />
          <button
            type="button"
            disabled={saving}
            onClick={() => setDraftAccess((prev) => (prev === "rw" ? "ro" : "rw"))}
            className={`h-7 rounded border px-2 text-[11px] font-semibold uppercase ${
              draftAccess === "rw"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                : "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
            }`}
            title="Toggle read-only (RO) / read-write (RW)"
          >
            {draftAccess}
          </button>
          <Button
            type="button"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => void handleManualAdd()}
            disabled={saving || !draftPath.trim()}
          >
            Add
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={() => {
              setAddingManual(false);
              setLocalError(null);
            }}
            disabled={saving}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          {canBrowseFolder ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 gap-1 px-2 text-[11px]"
              onClick={() => void handleBrowseAdd()}
              disabled={saving}
              data-testid="add-extra-root-browse-button"
            >
              <FolderOpen className="h-3 w-3" />
              Add Folder…
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 gap-1 px-2 text-[11px]"
            onClick={() => setAddingManual(true)}
            disabled={saving}
            data-testid="add-extra-root-manual-button"
          >
            <Plus className="h-3 w-3" />
            Add Path
          </Button>
        </div>
      )}

      {localError ? <p className="text-[11px] text-destructive">{localError}</p> : null}
    </div>
  );
}
