"use client";

import type { ReactNode } from "react";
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

export interface SkillConflictView {
  existingName: string;
  existingVersion?: string;
  incomingVersion?: string;
  renameValue: string;
  submitting: boolean;
}

interface SkillConflictDialogProps {
  conflict: SkillConflictView | null;
  onRenameChange: (value: string) => void;
  onResolve: (strategy: "overwrite" | "rename") => void;
  onClose: () => void;
}

export function SkillConflictDialog({
  conflict,
  onRenameChange,
  onResolve,
  onClose,
}: SkillConflictDialogProps): ReactNode {
  return (
    <Dialog
      open={conflict !== null}
      onOpenChange={(open) => {
        if (!open && !conflict?.submitting) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Skill already exists</DialogTitle>
          <DialogDescription>
            Skill named:{" "}
            <span className="font-mono font-medium text-foreground">
              {conflict?.existingName}
            </span>{" "}
          </DialogDescription>
        </DialogHeader>

        {(conflict?.existingVersion || conflict?.incomingVersion) && (
          <div className="space-y-1.5 rounded-md border bg-muted/40 px-3 py-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-muted-foreground">Current:</span>
                <span className="font-mono font-medium text-foreground">
                  {conflict.existingVersion ?? "—"}
                </span>
              </div>
              <span className="text-muted-foreground">→</span>
              <div className="flex items-center gap-1.5">
                <span className="text-muted-foreground">Incoming:</span>
                <span className="font-mono font-medium text-foreground">
                  {conflict.incomingVersion ?? "—"}
                </span>
              </div>
            </div>
          </div>
        )}

        <div className="space-y-2 py-2">
          <Label htmlFor="skill-import-rename">New name (if renaming)</Label>
          <Input
            id="skill-import-rename"
            value={conflict?.renameValue ?? ""}
            disabled={conflict?.submitting}
            onChange={(e) => onRenameChange(e.target.value)}
            placeholder="my-skill_123"
          />
        </div>

        <DialogFooter className="gap-2 sm:justify-end">
          <Button
            type="button"
            variant="outline"
            disabled={conflict?.submitting}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={conflict?.submitting || !conflict?.renameValue.trim()}
            onClick={() => onResolve("rename")}
          >
            Rename &amp; Import
          </Button>
          <Button
            type="button"
            disabled={conflict?.submitting}
            onClick={() => onResolve("overwrite")}
          >
            Overwrite
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
