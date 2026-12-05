"use client";

/**
 * ContentSafetyTable — Unified Single-Table Component for Safety Policies.
 *
 * Placed in the right column (60% width) of Guardrail Console.
 * Renders all regex and keyword_list safety policies with explicit Scope,
 * Match Type, Category, Action, and Severity controls.
 */

import { useState } from "react";
import { ShieldPlus, Plus, Trash2, SquarePen } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DeleteConfirmDialog } from "@/components/ui/delete-confirm-dialog";

export interface SafetyPolicyItem {
  id?: number;
  name?: string;
  displayName: string;
  description?: string | null;
  category:
    | "input_injection"
    | "output_redaction"
    | "secret_leak"
    | "topic_guard"
    | "model_eval";
  policyType: "regex" | "model_eval" | "keyword_list";
  action: "redact" | "block" | "warn";
  severity: "low" | "medium" | "high" | "critical";
  scope: "global" | "input" | "output";
  enabled: boolean;
  policyConfig?: Record<string, unknown>;
}

type EditableCategory = Exclude<SafetyPolicyItem["category"], "model_eval">;
type EditablePolicyType = Exclude<SafetyPolicyItem["policyType"], "model_eval">;

interface ContentSafetyTableProps {
  policies: SafetyPolicyItem[];
  onSavePolicy?: (policy: SafetyPolicyItem) => Promise<void>;
  onDeletePolicy?: (policyId: number) => Promise<void>;
}

const CATEGORY_META: Record<
  EditableCategory,
  {
    label: string;
    defaultAction: SafetyPolicyItem["action"];
  }
> = {
  input_injection: {
    label: "Prompt Injection",
    defaultAction: "block",
  },
  secret_leak: {
    label: "Secret Leak",
    defaultAction: "redact",
  },
  output_redaction: {
    label: "PII Redaction",
    defaultAction: "redact",
  },
  topic_guard: {
    label: "Topic Guard",
    defaultAction: "block",
  },
};

const SCOPE_CATEGORIES: Record<SafetyPolicyItem["scope"], EditableCategory[]> = {
  input: ["input_injection", "topic_guard", "secret_leak", "output_redaction"],
  output: ["output_redaction", "secret_leak", "topic_guard"],
  global: ["secret_leak", "output_redaction", "topic_guard"],
};

const SCOPE_META: Record<
  SafetyPolicyItem["scope"],
  { label: string; optionLabel: string; className: string }
> = {
  input: {
    label: "Input",
    optionLabel: "Input (User Prompt)",
    className: "bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20",
  },
  output: {
    label: "Output",
    optionLabel: "Output (LLM Response)",
    className: "bg-violet-500/10 text-violet-600 dark:text-violet-400 border-violet-500/20",
  },
  global: {
    label: "Both",
    optionLabel: "Both (Input & Output)",
    className: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20",
  },
};

const SCOPE_OPTIONS = (Object.keys(SCOPE_META) as SafetyPolicyItem["scope"][]).map((value) => ({
  value,
  label: SCOPE_META[value].optionLabel,
}));

const MATCH_TYPE_OPTIONS: Array<{ value: EditablePolicyType; label: string }> = [
  { value: "regex", label: "Regex Pattern" },
  { value: "keyword_list", label: "Keyword List" },
];

const SEVERITY_OPTIONS: Array<{ value: SafetyPolicyItem["severity"]; label: string }> = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "critical", label: "Critical" },
];

const ALL_ACTION_OPTIONS: Array<{ value: SafetyPolicyItem["action"]; label: string }> = [
  { value: "redact", label: "Redact (Mask & Replace)" },
  { value: "block", label: "Block (Reject & Log)" },
  { value: "warn", label: "Warn (Log Only)" },
];

const REDACT_ONLY_OPTIONS: Array<{ value: SafetyPolicyItem["action"]; label: string }> = [
  { value: "redact", label: "Redact (Mask & Replace)" },
];

function formatKeywordsForInput(raw: unknown): string {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string").join(", ");
  }
  return typeof raw === "string" ? raw : "";
}

function parseKeywordsInput(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[,\r\n]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    ),
  );
}

export function ContentSafetyTable({
  policies,
  onSavePolicy,
  onDeletePolicy,
}: ContentSafetyTableProps) {
  const [editingPolicy, setEditingPolicy] = useState<Partial<SafetyPolicyItem> | null>(null);
  const [keywordsInput, setKeywordsInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deletingPolicy, setDeletingPolicy] = useState<SafetyPolicyItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const visiblePolicies = policies.filter((p) => p.policyType !== "model_eval");

  const handleCreateNew = () => {
    setEditingPolicy({
      displayName: "",
      category: "input_injection",
      policyType: "regex",
      action: "block",
      severity: "medium",
      scope: "input",
      enabled: true,
      policyConfig: { pattern: "" },
    });
    setKeywordsInput("");
  };

  const handleEdit = (policy: SafetyPolicyItem) => {
    setEditingPolicy({
      ...policy,
      policyConfig: { ...(policy.policyConfig ?? {}) },
    });
    setKeywordsInput(formatKeywordsForInput(policy.policyConfig?.keywords));
  };

  const isKeywordPolicy = editingPolicy?.policyType === "keyword_list";
  const currentScope: SafetyPolicyItem["scope"] = editingPolicy?.scope ?? "input";
  const isRedactOnlyScope = currentScope === "output" || currentScope === "global";
  const availableCategoryOptions = SCOPE_CATEGORIES[currentScope].map((value) => ({
    value,
    label: CATEGORY_META[value].label,
  }));

  const canSave = Boolean(
    editingPolicy?.displayName?.trim() &&
      (isKeywordPolicy
        ? parseKeywordsInput(keywordsInput).length > 0
        : String(editingPolicy?.policyConfig?.pattern ?? "").trim().length > 0),
  );

  const handleSave = async () => {
    if (!editingPolicy?.displayName?.trim() || !onSavePolicy || !canSave) return;
    setSaving(true);
    try {
      const scope = editingPolicy.scope ?? "input";
      const allowedCategories = SCOPE_CATEGORIES[scope];
      const rawCat = editingPolicy.category as EditableCategory | undefined;
      const cat: EditableCategory =
        rawCat && allowedCategories.includes(rawCat) ? rawCat : allowedCategories[0];
      const policyType: EditablePolicyType =
        editingPolicy.policyType === "keyword_list" ? "keyword_list" : "regex";
      const action: SafetyPolicyItem["action"] =
        scope === "input" ? (editingPolicy.action ?? CATEGORY_META[cat].defaultAction) : "redact";

      const replacement = String(editingPolicy.policyConfig?.replacement ?? "").trim();
      const policyConfig: Record<string, unknown> =
        policyType === "keyword_list"
          ? {
              keywords: parseKeywordsInput(keywordsInput),
              ...(action === "redact" && replacement ? { replacement } : {}),
            }
          : {
              pattern: String(editingPolicy.policyConfig?.pattern ?? "").trim(),
              ...(action === "redact" && replacement ? { replacement } : {}),
            };

      await onSavePolicy({
        id: editingPolicy.id,
        name: editingPolicy.name && editingPolicy.name.trim() ? editingPolicy.name : undefined,
        displayName: editingPolicy.displayName.trim(),
        description: editingPolicy.description || undefined,
        category: cat,
        policyType,
        action,
        severity: editingPolicy.severity ?? "medium",
        scope,
        enabled: editingPolicy.enabled ?? true,
        policyConfig,
      });
      setEditingPolicy(null);
      setKeywordsInput("");
    } catch {
      // Error toast is handled by GuardrailsClientShell; keep dialog open so edits are preserved.
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteClick = (policy: SafetyPolicyItem) => {
    setDeletingPolicy(policy);
    setDeleteConfirmOpen(true);
  };

  const handleDeleteConfirm = async () => {
    if (!deletingPolicy?.id || !onDeletePolicy) return;
    setDeleting(true);
    try {
      await onDeletePolicy(deletingPolicy.id);
      setDeleteConfirmOpen(false);
      setDeletingPolicy(null);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header Bar */}
      <div className="flex h-9 shrink-0 items-center justify-between border-b bg-muted/20 px-3 py-1 mb-1.5 rounded-t-md">
        <div className="flex items-center gap-2">
          <ShieldPlus className="h-4 w-4 text-primary" />
          <span className="text-xs font-semibold text-foreground">Safety Policies</span>
          <Badge variant="secondary" className="text-[10px] px-1.5 py-0 h-4 font-mono">
            {visiblePolicies.filter((p) => p.enabled).length}/{visiblePolicies.length}
          </Badge>
        </div>

        <Button size="sm" variant="outline" className="h-6.5 text-[11px] gap-1 px-2" onClick={handleCreateNew}>
          <Plus className="h-3 w-3" />
          Add Policy
        </Button>
      </div>

      {/* Table Container */}
      <div className="flex-1 overflow-auto rounded-md border bg-background/50">
        <Table>
          <TableHeader className="bg-muted/40 sticky top-0">
            <TableRow className="h-7 border-b">
              <TableHead className="text-[11px] font-semibold py-1">Policy Name</TableHead>
              <TableHead className="text-[11px] font-semibold py-1">Category</TableHead>
              <TableHead className="text-[11px] font-semibold py-1">Scope</TableHead>
              <TableHead className="text-[11px] font-semibold py-1">Action</TableHead>
              <TableHead className="text-[11px] font-semibold py-1">Severity</TableHead>
              <TableHead className="text-[11px] font-semibold py-1">Status</TableHead>
              <TableHead className="text-[11px] font-semibold text-right py-1">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visiblePolicies.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="text-center text-xs text-muted-foreground py-6">
                  No safety policies configured
                </TableCell>
              </TableRow>
            ) : (
              visiblePolicies.map((p) => {
                const scopeInfo = SCOPE_META[p.scope] ?? SCOPE_META.global;
                const categoryLabel =
                  p.category !== "model_eval" && p.category in CATEGORY_META
                    ? CATEGORY_META[p.category].label
                    : p.category;

                return (
                  <TableRow key={p.id ?? p.name} className="h-8 hover:bg-muted/30">
                    <TableCell className="text-xs font-medium py-0.5">
                      <span className="font-semibold text-foreground">{p.displayName}</span>
                    </TableCell>
                    <TableCell className="py-0.5 text-xs text-muted-foreground">
                      {categoryLabel}
                    </TableCell>
                    <TableCell className="py-0.5">
                      <Badge
                        variant="outline"
                        className={cn("text-[10px] px-1.5 py-0 h-4 font-medium", scopeInfo.className)}
                      >
                        {scopeInfo.label}
                      </Badge>
                    </TableCell>
                    <TableCell className="py-0.5 text-xs font-medium capitalize">
                      <span
                        className={cn(
                          p.action === "block"
                            ? "text-red-600 dark:text-red-400 font-semibold"
                            : "text-foreground",
                        )}
                      >
                        {p.action}
                      </span>
                    </TableCell>
                    <TableCell className="py-0.5 text-xs text-muted-foreground capitalize">
                      {p.severity}
                    </TableCell>
                    <TableCell className="py-0.5">
                      <Switch
                        checked={p.enabled}
                        onCheckedChange={(checked) => {
                          if (!onSavePolicy) return;
                          void onSavePolicy({ ...p, enabled: checked }).catch(() => {
                            // Error toast handled by shell.
                          });
                        }}
                        className="scale-75"
                      />
                    </TableCell>
                    <TableCell className="text-right py-0.5">
                      <div className="flex justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-5 w-5"
                          onClick={() => handleEdit(p)}
                        >
                          <SquarePen className="h-2.5 w-2.5" />
                        </Button>
                        {p.id && onDeletePolicy && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-5 w-5 text-destructive"
                            onClick={() => handleDeleteClick(p)}
                          >
                            <Trash2 className="h-2.5 w-2.5" />
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      {/* Delete Confirmation Dialog */}
      <DeleteConfirmDialog
        title="Delete safety policy"
        description={
          <span>
            Are you sure you want to delete the safety policy{" "}
            <strong className="font-mono">{deletingPolicy?.displayName}</strong>? This action cannot be undone.
          </span>
        }
        open={deleteConfirmOpen}
        onOpenChange={setDeleteConfirmOpen}
        onConfirm={handleDeleteConfirm}
        deleting={deleting}
      />

      {/* Policy Edit / Create Modal */}
      <Dialog
        open={!!editingPolicy}
        onOpenChange={(open) => {
          if (!open) {
            setEditingPolicy(null);
            setKeywordsInput("");
          }
        }}
      >
        <DialogContent className="sm:max-w-[480px]">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold">
              {editingPolicy?.id ? "Edit Safety Policy" : "Create Safety Policy"}
            </DialogTitle>
          </DialogHeader>

          {editingPolicy && (
            <div className="space-y-3.5 py-1 text-xs">
              <div className="space-y-1">
                <Label>Display Name</Label>
                <Input
                  value={editingPolicy.displayName ?? ""}
                  onChange={(e) => setEditingPolicy({ ...editingPolicy, displayName: e.target.value })}
                  placeholder="e.g. Sensitive SSN Redaction"
                  className="h-8 text-xs"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label>Scope</Label>
                  <Select
                    value={currentScope}
                    items={SCOPE_OPTIONS}
                    onValueChange={(val: string | null) => {
                      if (!val) return;
                      const nextScope = val as SafetyPolicyItem["scope"];
                      const allowed = SCOPE_CATEGORIES[nextScope];
                      const currentCat = editingPolicy.category as EditableCategory | undefined;
                      const nextCategory =
                        !editingPolicy.id || !currentCat || !allowed.includes(currentCat)
                          ? allowed[0]
                          : currentCat;
                      const nextAction: SafetyPolicyItem["action"] =
                        nextScope === "input"
                          ? editingPolicy.id
                            ? (editingPolicy.action ?? CATEGORY_META[nextCategory].defaultAction)
                            : CATEGORY_META[nextCategory].defaultAction
                          : "redact";
                      setEditingPolicy({
                        ...editingPolicy,
                        scope: nextScope,
                        category: nextCategory,
                        action: nextAction,
                      });
                    }}
                  >
                    <SelectTrigger className="w-full h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {SCOPE_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label>Category</Label>
                  <Select
                    value={editingPolicy.category}
                    items={availableCategoryOptions}
                    onValueChange={(val: string | null) => {
                      if (!val) return;
                      const catVal = val as EditableCategory;
                      setEditingPolicy({
                        ...editingPolicy,
                        category: catVal,
                        ...(!editingPolicy.id && currentScope === "input"
                          ? { action: CATEGORY_META[catVal].defaultAction }
                          : {}),
                      });
                    }}
                  >
                    <SelectTrigger className="w-full h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {availableCategoryOptions.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label>Match Type</Label>
                  <Select
                    value={editingPolicy.policyType}
                    items={MATCH_TYPE_OPTIONS}
                    onValueChange={(val: string | null) => {
                      if (!val) return;
                      setEditingPolicy({
                        ...editingPolicy,
                        policyType: val as EditablePolicyType,
                      });
                    }}
                  >
                    <SelectTrigger className="w-full h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {MATCH_TYPE_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label>Severity</Label>
                  <Select
                    value={editingPolicy.severity}
                    items={SEVERITY_OPTIONS}
                    onValueChange={(val: string | null) => {
                      if (!val) return;
                      setEditingPolicy({
                        ...editingPolicy,
                        severity: val as SafetyPolicyItem["severity"],
                      });
                    }}
                  >
                    <SelectTrigger className="w-full h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {SEVERITY_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="space-y-1">
                <Label>Action</Label>
                <Select
                  value={isRedactOnlyScope ? "redact" : editingPolicy.action}
                  items={isRedactOnlyScope ? REDACT_ONLY_OPTIONS : ALL_ACTION_OPTIONS}
                  disabled={isRedactOnlyScope}
                  onValueChange={(val: string | null) =>
                    val &&
                    setEditingPolicy({
                      ...editingPolicy,
                      action: val as SafetyPolicyItem["action"],
                    })
                  }
                >
                  <SelectTrigger className="w-full h-8 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(isRedactOnlyScope ? REDACT_ONLY_OPTIONS : ALL_ACTION_OPTIONS).map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {isRedactOnlyScope && (
                  <p className="text-[11px] text-muted-foreground">
                    Streaming output supports redaction only. Choose Input scope to block or warn.
                  </p>
                )}
              </div>

              {isKeywordPolicy ? (
                <div className="space-y-1 border-t pt-2.5">
                  <Label>Keywords (comma or newline separated)</Label>
                  <Textarea
                    value={keywordsInput}
                    onChange={(e) => setKeywordsInput(e.target.value)}
                    placeholder="e.g. internal_codename, secret_project"
                    rows={3}
                    className="min-h-16 text-xs font-mono"
                  />
                </div>
              ) : (
                <div className="space-y-1 border-t pt-2.5">
                  <Label>Regex Pattern</Label>
                  <Input
                    value={(editingPolicy.policyConfig?.pattern as string) ?? ""}
                    onChange={(e) =>
                      setEditingPolicy({
                        ...editingPolicy,
                        policyConfig: {
                          ...editingPolicy.policyConfig,
                          pattern: e.target.value,
                        },
                      })
                    }
                    placeholder="e.g. \\b\\d{17}[\\dXx]\\b"
                    className="h-8 text-xs font-mono"
                  />
                </div>
              )}

              {(isRedactOnlyScope || editingPolicy.action === "redact") && (
                <div className="space-y-1">
                  <Label>Replacement Text</Label>
                  <Input
                    value={(editingPolicy.policyConfig?.replacement as string) ?? ""}
                    onChange={(e) =>
                      setEditingPolicy({
                        ...editingPolicy,
                        policyConfig: {
                          ...editingPolicy.policyConfig,
                          replacement: e.target.value,
                        },
                      })
                    }
                    placeholder="[REDACTED]"
                    className="h-8 text-xs font-mono"
                  />
                </div>
              )}
            </div>
          )}

          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setEditingPolicy(null);
                setKeywordsInput("");
              }}
            >
              Cancel
            </Button>
            <Button size="sm" onClick={handleSave} disabled={saving || !canSave}>
              {saving ? "Saving..." : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
