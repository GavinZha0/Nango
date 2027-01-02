import { useEffect, useRef, useState, type FormEvent } from "react";
import type { CodeflowSummaryDto } from "@nango/shared";
import { api } from "../../lib/api";
import { ModalDialog } from "../shared/ModalDialog";
import { RequiredStar } from "../shared/RequiredStar";

export interface PublishCodeflowDialogProps {
  sessionId: string;
  itemId: string;
  revision: number;
  defaultTitle: string;
  defaultGroup?: string;
  defaultSlug?: string;
  onClose: () => void;
  onPublished: (cf: CodeflowSummaryDto) => void;
}

export function PublishCodeflowDialog({
  sessionId,
  itemId,
  revision,
  defaultTitle,
  defaultGroup,
  defaultSlug,
  onClose,
  onPublished,
}: PublishCodeflowDialogProps) {
  const [title, setTitle] = useState(defaultTitle);
  const [group, setGroup] = useState(defaultGroup || "general");
  const [groups, setGroups] = useState<string[]>([]);
  const [missingTitle, setMissingTitle] = useState(false);
  const [saving, setSaving] = useState(false);
  const [needsForce, setNeedsForce] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void api
      .listCodeflowGroups()
      .then((res) => setGroups(res.groups))
      .catch(() => {});
  }, []);

  async function submitPublish(force = false) {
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
      const res = await api.publishCodeflow({
        sessionId,
        itemId,
        revision,
        title: trimmedTitle,
        group: group.trim() || "general",
        ...(defaultSlug ? { slug: defaultSlug } : {}),
        ...(force ? { force: true } : {}),
      });
      onPublished(res.codeflow);
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to publish codeflow.";
      if (/changed on disk/i.test(msg)) setNeedsForce(true);
      setError(msg);
    } finally {
      setSaving(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void submitPublish(needsForce);
  }

  return (
    <ModalDialog
      title="Save to Codeflows"
      onClose={onClose}
      onSubmit={handleSubmit}
      saving={saving}
      error={error}
      maxWidthClass="max-w-md"
    >
      <div className="space-y-1.5">
        <label htmlFor="codeflow-title" className="block font-medium text-foreground">
          Title
          <RequiredStar />
        </label>
        <input
          ref={titleRef}
          id="codeflow-title"
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
            if (missingTitle && e.target.value.trim()) setMissingTitle(false);
          }}
          placeholder="Codeflow title"
          className={`h-8 w-full rounded-md border bg-background px-2.5 text-xs outline-none ${
            missingTitle
              ? "border-destructive ring-1 ring-destructive/40"
              : "border-input focus:border-ring"
          }`}
        />
      </div>

      <div className="space-y-1.5">
        <label htmlFor="codeflow-group" className="block font-medium text-foreground">
          Group
        </label>
        <input
          id="codeflow-group"
          list="codeflow-group-suggestions"
          value={group}
          onChange={(e) => setGroup(e.target.value)}
          placeholder="general"
          className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus:border-ring"
        />
        <datalist id="codeflow-group-suggestions">
          {groups.map((g) => (
            <option key={g} value={g} />
          ))}
        </datalist>
      </div>
    </ModalDialog>
  );
}
