import { useState } from "react";
import { AlertTriangle, Lock, Pencil, Plus, Trash2 } from "lucide-react";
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

interface DisplayEntry {
  rule: PrivacyRuleConfig;
  description?: string;
  isBuiltinPreset: boolean;
  activeInScope: boolean;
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

  // Build unified list: built-in presets first (always visible), then custom rules.
  const matchedPresetRuleIds = new Set<string>();
  const presetEntries: DisplayEntry[] = presets.map((preset) => {
    const existing = sensitive.rules.find((r) => r.preset === preset.id);
    if (existing) {
      matchedPresetRuleIds.add(existing.id);
      return {
        rule: existing,
        description: preset.description,
        isBuiltinPreset: true,
        activeInScope: existing.enabled && existing.scopes.includes(scope),
      };
    }
    const virtualRule: PrivacyRuleConfig = {
      id: preset.id.replaceAll("_", "-"),
      name: preset.name,
      preset: preset.id,
      scopes: [scope],
      action: "mask",
      replacement: preset.defaultReplacement,
      maxMatchLength: preset.maxMatchLength,
      enabled: false,
    };
    return {
      rule: virtualRule,
      description: preset.description,
      isBuiltinPreset: true,
      activeInScope: false,
    };
  });

  const customEntries: DisplayEntry[] = sensitive.rules
    .filter((r) => !matchedPresetRuleIds.has(r.id))
    .filter((r) => showAllScopes || r.scopes.includes(scope))
    .map((rule) => ({
      rule,
      isBuiltinPreset: false,
      activeInScope: rule.enabled && rule.scopes.includes(scope),
    }));

  const entries = [...presetEntries, ...customEntries];
  const activeCount = entries.filter((e) => e.activeInScope).length;
  const existingIds = new Set(sensitive.rules.map((r) => r.id));

  const toggleRuleForCurrentScope = (entry: DisplayEntry, checked: boolean) => {
    updateSensitive((prev) => {
      const idx = prev.rules.findIndex((r) => r.id === entry.rule.id);
      const rules = [...prev.rules];

      if (checked) {
        if (idx >= 0) {
          const cur = rules[idx]!;
          const nextScopes = cur.scopes.includes(scope) ? cur.scopes : [...cur.scopes, scope];
          const nextAction = nextScopes.some((s) => s !== "input") ? "mask" : cur.action;
          rules[idx] = { ...cur, enabled: true, scopes: nextScopes, action: nextAction };
        } else {
          rules.push({ ...entry.rule, enabled: true, scopes: [scope], action: "mask" });
        }
      } else if (idx >= 0) {
        const cur = rules[idx]!;
        const remainingScopes = cur.scopes.filter((s) => s !== scope);
        if (remainingScopes.length > 0) {
          rules[idx] = { ...cur, scopes: remainingScopes };
        } else {
          rules[idx] = { ...cur, enabled: false };
        }
      }

      return { ...prev, rules };
    });
  };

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

      {/* Tool-result masking caution */}
      {scope === "tool_result" && (
        <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px] text-amber-600 dark:text-amber-400">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            Masking tool outputs is opt-in: altering database rows, logs, or file contents before
            they reach the model may affect task accuracy.
          </span>
        </div>
      )}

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

      {/* Summary & Custom-rule Scope Filter */}
      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
        <span>
          {activeCount}/{entries.length} active on {scope}
        </span>
        {sensitive.rules.some((r) => !matchedPresetRuleIds.has(r.id)) && (
          <label className="inline-flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={showAllScopes}
              onChange={(e) => setShowAllScopes(e.target.checked)}
              className="rounded border-border"
            />
            <span>Show all custom rules</span>
          </label>
        )}
      </div>

      {/* Built-in Presets + Custom Rules Table */}
      <div className="overflow-x-auto rounded-md border border-border bg-background">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="border-b border-border bg-muted/40 text-[10px] uppercase tracking-wider text-muted-foreground">
            <tr>
              <th className="px-2.5 py-1.5 font-semibold">Rule</th>
              <th className="px-2 py-1.5 font-semibold">Type</th>
              <th className="px-2 py-1.5 font-semibold">Mask</th>
              <th className="px-2 py-1.5 text-center font-semibold">On</th>
              {!readOnly && <th className="px-2 py-1.5 text-right font-semibold">Actions</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {entries.map((entry) => {
              const { rule, description, isBuiltinPreset, activeInScope } = entry;
              return (
                <tr
                  key={rule.id}
                  className={
                    activeInScope ? "bg-emerald-500/5 hover:bg-emerald-500/10" : "hover:bg-muted/20"
                  }
                >
                  <td className="px-2.5 py-2 align-middle">
                    <div className="font-medium text-foreground leading-snug">{rule.name}</div>
                    {description && (
                      <div className="mt-0.5 text-[10px] text-muted-foreground line-clamp-1">
                        {description}
                      </div>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-2 py-2 align-middle">
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                      {isBuiltinPreset ? "preset" : rule.keywords?.length ? "keywords" : "regex"}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-2 py-2 align-middle">
                    {rule.action === "block" ? (
                      <span className="font-semibold text-destructive">Block</span>
                    ) : (
                      <code className="rounded border border-border/60 bg-muted/30 px-1 py-0.5 font-mono text-[10px] text-foreground">
                        {rule.replacement ?? "[REDACTED]"}
                      </code>
                    )}
                  </td>
                  <td className="px-2 py-2 text-center align-middle">
                    <input
                      type="checkbox"
                      aria-label={`Enable ${rule.name} for ${scope}`}
                      disabled={readOnly}
                      checked={activeInScope}
                      onChange={(e) => toggleRuleForCurrentScope(entry, e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-border"
                    />
                  </td>
                  {!readOnly && (
                    <td className="whitespace-nowrap px-2 py-2 text-right align-middle">
                      <div className="inline-flex items-center gap-0.5">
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
                        {!isBuiltinPreset && (
                          <button
                            type="button"
                            title="Delete"
                            onClick={() => setDeletingRule(rule)}
                            className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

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
