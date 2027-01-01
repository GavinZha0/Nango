import { useEffect, useRef, useState, type FormEvent } from "react";
import type { SavedCanvasArtifactRef } from "@nango/shared";
import { api } from "../../lib/api";
import { ModalDialog } from "../shared/ModalDialog";
import { RequiredStar } from "../shared/RequiredStar";

export interface SaveArtifactDialogProps {
  sessionId: string;
  itemId: string;
  revision: number;
  defaultTitle: string;
  onClose: () => void;
  onSaved: (ref: SavedCanvasArtifactRef) => void;
}

export function SaveArtifactDialog({
  sessionId,
  itemId,
  revision,
  defaultTitle,
  onClose,
  onSaved,
}: SaveArtifactDialogProps) {
  const [title, setTitle] = useState(defaultTitle);
  const [folder, setFolder] = useState("general");
  const [folders, setFolders] = useState<string[]>([]);
  const [missingTitle, setMissingTitle] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void api
      .listArtifactFolders()
      .then((res) => setFolders(res.folders))
      .catch(() => {});
  }, []);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setMissingTitle(true);
      titleRef.current?.focus();
      return;
    }
    setMissingTitle(false);
    setError(null);
    setSaving(true);
    try {
      const res = await api.saveArtifact({
        sessionId,
        itemId,
        revision,
        title: trimmedTitle,
        folder: folder.trim() || "general",
      });
      onSaved({
        artifactId: res.artifact.id,
        version: res.version,
        sourceRevision: revision,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save artifact.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalDialog
      title="Save Artifact"
      onClose={onClose}
      onSubmit={(e) => void handleSubmit(e)}
      saving={saving}
      error={error}
      maxWidthClass="max-w-md"
    >
      <div className="space-y-1.5">
        <label htmlFor="artifact-title" className="block font-medium text-foreground">
          Title
          <RequiredStar />
        </label>
        <input
          ref={titleRef}
          id="artifact-title"
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
            if (missingTitle && e.target.value.trim()) setMissingTitle(false);
          }}
          placeholder="Artifact title"
          className={`h-8 w-full rounded-md border bg-background px-2.5 text-xs outline-none ${
            missingTitle
              ? "border-destructive ring-1 ring-destructive/40"
              : "border-input focus:border-ring"
          }`}
        />
      </div>

      <div className="space-y-1.5">
        <label htmlFor="artifact-folder" className="block font-medium text-foreground">
          Folder
        </label>
        <input
          id="artifact-folder"
          list="artifact-folder-suggestions"
          value={folder}
          onChange={(e) => setFolder(e.target.value)}
          placeholder="general"
          className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus:border-ring"
        />
        <datalist id="artifact-folder-suggestions">
          {folders.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
      </div>
    </ModalDialog>
  );
}
