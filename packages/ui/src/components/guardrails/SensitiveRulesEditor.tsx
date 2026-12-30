import { useState } from "react";
import { Lock, Pencil, Plus, Trash2 } from "lucide-react";
import type {
  GuardrailsConfig,
  PrivacyPresetSpec,
  PrivacyRuleConfig,
  PrivacyScope,
} from "@nango/shared";
import { DeleteConfirmDialog } from "../DeleteConfirmDialog";
import { RuleDialog } from "./RuleDialog";

interface SensitiveRulesEditorProps {
  scope: PrivacyScope;
  config: GuardrailsConfig;
  presets: readonly PrivacyPresetSpec[];
  readOnly: boolean;
  saving: boolean;
  saveError: string | null;
  onSaveConfig: (next: GuardrailsConfig) => Promise<void>;
}

export function SensitiveRulesEditor({
  scope,
  config,
  presets,
  readOnly,
  saving,
  saveError,
  onSaveConfig,
}: SensitiveRulesEditorProps) {
  const [draft, setDraft] = useState<GuardrailsConfig>(config);
  const [dirty, setDirty] = useState(false);
  const [showAllScopes, setShowAllScopes] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<PrivacyRuleConfig | null>(null);
  const [deletingRule, setDeletingRule] = useState<PrivacyRuleConfig | null>(null);

  const activeConfig = dirty ? draft : config;
  const sensitive = activeConfig.sensitive;

  const updateSensitive = (
    updater: (prev: GuardrailsConfig["sensitive"]) => GuardrailsConfig["sensitive"],
  ) => {
    setDraft((prev) => {
      const base = dirty ? prev : config;
      return { ...base, sensitive: updater(base.sensitive) };
    });
    setDirty(true);
  };

  const visibleRules = showAllScopes
    ? sensitive.rules
    : sensitive.rules.filter((r) => r.scopes.includes(scope));

  const existingIds = new Set(sensitive.rules.map((r) => r.id));

  const handleRuleSave = (rule: PrivacyRuleConfig) => {
    updateSensitive((prev) => {
      const idx = prev.rules.findIndex((r) => r.id === rule.id);
      const rules = [...prev.rules];
      if (idx >= 0) rules[idx] = rule;
      else rules.push(rule);
      return { ...prev, rules };
    });
    setDialogOpen(false);
    setEditingRule(null);
  };

  const handleConfirmDelete = () => {
    if (!deletingRule) return;
    const id = deletingRule.id;
    updateSensitive((prev) => ({
      ...prev,
      rules: prev.rules.filter((r) => r.id !== id),
    }));
    setDeletingRule(null);
  };

  const handleCommit = async () => {
    await onSaveConfig(activeConfig);
    setDirty(false);
  };

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Sensitive Data Rules
        </h3>
        {!readOnly && (
          <button
            type="button"
            onClick={() => {
              setEditingRule(null);
              setDialogOpen(true);
            }}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] font-medium hover:bg-accent"
          >
            <Plus className="h-3 w-3" />
            Add rule
          </button>
        )}
      </div>

      {saveError && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive">
          {saveError}
        </div>
      )}

      {/* Locked Vault Secret Redaction Row */}
      <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2">
        <div className="flex items-center gap-2 min-w-0">
          <Lock className="h-3.5 w-3.5 shrink-0 text-amber-500" />
          <span className="text-[11px] font-medium text-foreground">
            Known credentials from the vault — always masked
          </span>
        </div>
        <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
          Locked
        </span>
      </div>

      {/* Input Secret Detection Controls */}
      {scope === "input" && (
        <div className="rounded-md border border-border bg-muted/20 p-2.5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="text-xs font-medium text-foreground">Input Secret Detection</p>
              <p className="text-[11px] text-muted-foreground">
                Detects pasted vault secrets and credential formats (sk-, AKIA, JWT, PEM).
              </p>
            </div>
            <input
              type="checkbox"
              aria-label="Toggle input secret detection"
              disabled={readOnly}
              checked={sensitive.secretDetection.enabled}
              onChange={(e) =>
                updateSensitive((prev) => ({
                  ...prev,
                  secretDetection: { ...prev.secretDetection, enabled: e.target.checked },
                }))
              }
              className="h-4 w-4 rounded border-border"
            />
          </div>
          {sensitive.secretDetection.enabled && (
            <div className="flex items-center justify-between gap-2 pt-1 border-t border-border/60">
              <span className="text-[11px] text-muted-foreground">Action</span>
              <select
                aria-label="Input secret detection action"
                disabled={readOnly}
                value={sensitive.secretDetection.action}
                onChange={(e) =>
                  updateSensitive((prev) => ({
                    ...prev,
                    secretDetection: {
                      ...prev.secretDetection,
                      action: e.target.value as "warn" | "redact" | "block",
                    },
                  }))
                }
                className="h-7 rounded-md border border-border bg-background px-2 text-[11px] disabled:opacity-60"
              >
                <option value="redact">Redact</option>
                <option value="warn">Warn</option>
                <option value="block">Block</option>
              </select>
            </div>
          )}
        </div>
      )}

      {/* Scope Filter Toggle */}
      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
        <span>
          {visibleRules.length} {visibleRules.length === 1 ? "rule" : "rules"}
        </span>
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={showAllScopes}
            onChange={(e) => setShowAllScopes(e.target.checked)}
            className="rounded border-border"
          />
          <span>Show all scopes</span>
        </label>
      </div>

      {/* Rules List */}
      {visibleRules.length === 0 ? (
        <p className="rounded-md border border-border/60 bg-muted/15 p-3 text-[11px] text-muted-foreground">
          No privacy rules configured for this scope.
        </p>
      ) : (
        <div className="space-y-1.5">
          {visibleRules.map((rule) => (
            <div
              key={rule.id}
              className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/15 px-2.5 py-2"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-xs font-medium text-foreground">{rule.name}</span>
                  <span className="rounded bg-muted px-1 py-0.5 text-[10px] font-mono text-muted-foreground">
                    {rule.preset ? "preset" : rule.keywords?.length ? "keywords" : "regex"}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                  {rule.scopes.map((s) => (
                    <span
                      key={s}
                      className="rounded border border-border/60 bg-background px-1 py-0.5"
                    >
                      {s}
                    </span>
                  ))}
                  <span className="capitalize">· {rule.action}</span>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <input
                  type="checkbox"
                  aria-label={`Enable ${rule.name}`}
                  disabled={readOnly}
                  checked={rule.enabled}
                  onChange={(e) =>
                    updateSensitive((prev) => ({
                      ...prev,
                      rules: prev.rules.map((r) =>
                        r.id === rule.id ? { ...r, enabled: e.target.checked } : r,
                      ),
                    }))
                  }
                  className="h-3.5 w-3.5 rounded border-border"
                />
                {!readOnly && (
                  <>
                    <button
                      type="button"
                      title="Edit"
                      onClick={() => {
                        setEditingRule(rule);
                        setDialogOpen(true);
                      }}
                      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      title="Delete"
                      onClick={() => setDeletingRule(rule)}
                      className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Save / Cancel Bar */}
      {!readOnly && dirty && (
        <div className="flex items-center justify-end gap-2 border-t border-border pt-2.5">
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              setDraft(config);
              setDirty(false);
            }}
            className="rounded-md border border-border px-2.5 py-1 text-xs hover:bg-accent"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleCommit()}
            className="rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {saving ? "Saving..." : "Save"}
          </button>
        </div>
      )}

      {dialogOpen && (
        <RuleDialog
          key={editingRule?.id ?? "new"}
          open={dialogOpen}
          initialRule={editingRule}
          defaultScope={scope}
          presets={presets}
          existingIds={existingIds}
          onCancel={() => {
            setDialogOpen(false);
            setEditingRule(null);
          }}
          onSave={handleRuleSave}
        />
      )}

      <DeleteConfirmDialog
        open={Boolean(deletingRule)}
        title="Delete privacy rule"
        description={
          <span>
            Delete privacy rule <strong className="font-mono">{deletingRule?.name}</strong>? You
            will still need to click Save to write changes to policies.yaml.
          </span>
        }
        onCancel={() => setDeletingRule(null)}
        onConfirm={handleConfirmDelete}
      />
    </section>
  );
}
