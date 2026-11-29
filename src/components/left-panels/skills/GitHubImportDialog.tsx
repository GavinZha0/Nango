"use client";

import { Loader2, Search } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";

export interface GitHubSkillCandidate {
  packDir: string;
  name: string;
  description: string;
}

export type GitHubImportOutcome =
  | { outcome: "imported" }
  | { outcome: "conflict" }
  | {
      outcome: "needs-selection";
      repo: string;
      ref: string;
      candidates: GitHubSkillCandidate[];
    }
  | { outcome: "error"; error: string };

interface GitHubImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (
    input: string,
    selected?: { packDir: string; ref: string },
  ) => Promise<GitHubImportOutcome>;
}

export function GitHubImportDialog({
  open,
  onOpenChange,
  onSubmit,
}: GitHubImportDialogProps): ReactNode {
  const [input, setInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<{
    repo: string;
    ref: string;
    candidates: GitHubSkillCandidate[];
  } | null>(null);
  const [candidateQuery, setCandidateQuery] = useState("");

  function resetAndClose(clearInput: boolean): void {
    setError(null);
    setSelection(null);
    setCandidateQuery("");
    if (clearInput) setInput("");
    onOpenChange(false);
  }

  async function handleRun(selected?: { packDir: string; ref: string }): Promise<void> {
    const trimmed = input.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await onSubmit(trimmed, selected);
      if (res.outcome === "imported" || res.outcome === "conflict") {
        resetAndClose(true);
      } else if (res.outcome === "needs-selection") {
        setSelection({
          repo: res.repo,
          ref: res.ref,
          candidates: res.candidates,
        });
        setCandidateQuery("");
      } else {
        setError(res.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Import failed");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          resetAndClose(false);
        }
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Import skill from GitHub</DialogTitle>
          <DialogDescription>
            Paste a public GitHub URL, <span className="font-mono">owner/repo</span>, or an{" "}
            <span className="font-mono">npx skills add</span> command.
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleRun();
          }}
          className="space-y-3"
        >
          <div className="space-y-1.5">
            <Label htmlFor="skill-github-import-input">GitHub URL or command</Label>
            <Input
              id="skill-github-import-input"
              data-testid="skill-github-import-input"
              value={input}
              disabled={submitting}
              onChange={(e) => {
                setInput(e.target.value);
                setError(null);
                if (selection) setSelection(null);
              }}
              placeholder="https://github.com/owner/repo/tree/main/skills/... or npx skills add ..."
              autoFocus
            />
          </div>

          {error && (
            <p
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              data-testid="skill-github-import-error"
            >
              {error}
            </p>
          )}

          {selection && (
            <div className="space-y-2 rounded-md border bg-muted/20 p-2.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-foreground">
                  Select a skill from{" "}
                  <span className="font-mono">{selection.repo}</span>
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {selection.candidates.length} found
                </span>
              </div>

              {selection.candidates.length > 6 && (
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={candidateQuery}
                    onChange={(e) => setCandidateQuery(e.target.value)}
                    placeholder="Filter skills…"
                    className="h-7 pl-7 text-xs"
                  />
                </div>
              )}

              <ScrollArea className="max-h-60">
                <div className="divide-y divide-border/40 pr-2">
                  {selection.candidates
                    .filter((c) => {
                      const q = candidateQuery.trim().toLowerCase();
                      if (!q) return true;
                      return (
                        c.name.toLowerCase().includes(q)
                        || c.packDir.toLowerCase().includes(q)
                        || c.description.toLowerCase().includes(q)
                      );
                    })
                    .map((candidate) => (
                      <div
                        key={candidate.packDir || "__root__"}
                        className="flex items-start justify-between gap-2 py-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-medium text-foreground">
                              {candidate.name}
                            </span>
                            {candidate.packDir && (
                              <span className="truncate font-mono text-[10px] text-muted-foreground">
                                {candidate.packDir}
                              </span>
                            )}
                          </div>
                          {candidate.description && (
                            <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                              {candidate.description}
                            </p>
                          )}
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          className="h-6 shrink-0 px-2 text-xs"
                          disabled={submitting}
                          onClick={() =>
                            void handleRun({
                              packDir: candidate.packDir,
                              ref: selection.ref,
                            })
                          }
                          data-testid={`skill-github-pick-${candidate.name}`}
                        >
                          {submitting ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            "Import"
                          )}
                        </Button>
                      </div>
                    ))}
                </div>
              </ScrollArea>
            </div>
          )}

          <DialogFooter className="gap-2 sm:justify-end">
            <Button
              type="button"
              variant="outline"
              disabled={submitting}
              onClick={() => resetAndClose(false)}
            >
              Cancel
            </Button>
            {!selection && (
              <Button
                type="submit"
                disabled={submitting || !input.trim()}
                data-testid="skill-github-import-submit"
              >
                {submitting && (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                )}
                Import
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
