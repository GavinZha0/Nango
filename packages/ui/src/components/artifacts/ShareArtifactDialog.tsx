import { useState, type FormEvent } from "react";
import {
  ARTIFACT_SHARE_TTL_OPTIONS,
  DEFAULT_ARTIFACT_SHARE_TTL_SEC,
  type ArtifactShareDto,
  type ArtifactShareTtlSec,
} from "@nango/shared";
import { Check, Copy, Link2, Trash2 } from "lucide-react";
import { api } from "../../lib/api";
import { ModalDialog } from "../shared/ModalDialog";

export interface ShareArtifactDialogProps {
  artifactId: string;
  title: string;
  version: number;
  shares: ArtifactShareDto[];
  onClose: () => void;
  onSharesChanged: (next: ArtifactShareDto[]) => void;
}

function formatExpiry(iso: string): string {
  const diffMs = new Date(iso).getTime() - Date.now();
  if (diffMs <= 0) return "Expired";
  const hours = Math.ceil(diffMs / 3_600_000);
  if (hours < 24) return `${hours}h left`;
  const days = Math.ceil(hours / 24);
  return `${days}d left`;
}

export function ShareArtifactDialog({
  artifactId,
  title,
  version,
  shares,
  onClose,
  onSharesChanged,
}: ShareArtifactDialogProps) {
  const [ttlSec, setTtlSec] = useState<ArtifactShareTtlSec>(DEFAULT_ARTIFACT_SHARE_TTL_SEC);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setCreating(true);
    try {
      const res = await api.createArtifactShare(artifactId, { version, ttlSec });
      setCreatedUrl(res.url);
      setCopied(false);
      onSharesChanged([res.share, ...shares]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create share link.");
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(shareId: string) {
    setError(null);
    setRevokingId(shareId);
    try {
      await api.revokeArtifactShare(shareId);
      onSharesChanged(shares.filter((s) => s.id !== shareId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to revoke share link.");
    } finally {
      setRevokingId(null);
    }
  }

  async function handleCopy() {
    if (!createdUrl) return;
    await navigator.clipboard.writeText(createdUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <ModalDialog
      title={`Share "${title}" (v${version})`}
      onClose={onClose}
      onSubmit={(e) => void handleCreate(e)}
      error={error}
      maxWidthClass="max-w-lg"
      footer={
        <div className="flex justify-end border-t border-border pt-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent"
          >
            Close
          </button>
        </div>
      }
    >
      <div className="flex items-end gap-2">
        <div className="flex-1 space-y-1.5">
          <label htmlFor="share-ttl" className="block font-medium text-foreground">
            Expires in
          </label>
          <select
            id="share-ttl"
            value={ttlSec}
            onChange={(e) => setTtlSec(Number(e.target.value) as ArtifactShareTtlSec)}
            className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus:border-ring"
          >
            {ARTIFACT_SHARE_TTL_OPTIONS.map((opt) => (
              <option key={opt.seconds} value={opt.seconds}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        <button
          type="submit"
          disabled={creating}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          <Link2 className="h-3.5 w-3.5" />
          <span>{creating ? "Creating…" : "Create link"}</span>
        </button>
      </div>

      {createdUrl && (
        <div className="space-y-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-2.5">
          <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
            Read-only LAN link created (copy now — shown once)
          </div>
          <div className="flex items-center gap-1.5">
            <input
              readOnly
              value={createdUrl}
              onFocus={(e) => e.currentTarget.select()}
              className="h-7 flex-1 rounded border border-input bg-background px-2 font-mono text-[11px] outline-none"
            />
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex h-7 items-center gap-1 rounded border border-border bg-background px-2 text-xs hover:bg-accent"
            >
              {copied ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
          </div>
        </div>
      )}

      {shares.length > 0 && (
        <div className="space-y-1.5 pt-1">
          <div className="text-[11px] font-medium text-muted-foreground">Active links</div>
          <div className="max-h-48 space-y-1 overflow-y-auto">
            {shares.map((s) => (
              <div
                key={s.id}
                className="flex items-center justify-between gap-2 rounded-md border border-border/80 bg-muted/20 px-2.5 py-1.5 text-[11px]"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="rounded bg-muted px-1 font-mono text-[10px]">v{s.version}</span>
                  <span className="font-mono text-muted-foreground">/s/{s.tokenPrefix}…</span>
                  <span className="text-muted-foreground">{formatExpiry(s.expiresAt)}</span>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    {s.viewCount} {s.viewCount === 1 ? "view" : "views"}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={revokingId === s.id}
                  onClick={() => void handleRevoke(s.id)}
                  title="Revoke link"
                  aria-label="Revoke link"
                  className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-destructive disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </ModalDialog>
  );
}
