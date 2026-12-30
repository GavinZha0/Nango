import { ExternalLink } from "lucide-react";
import type {
  GuardrailsConfig,
  PrivacyPresetSpec,
  PrivacyScope,
  SecurityCheckpointId,
} from "@nango/shared";
import type { SecurityMapNodeDto } from "../../lib/api";
import { SensitiveRulesEditor } from "./SensitiveRulesEditor";

interface NodeDrawerProps {
  node: SecurityMapNodeDto | null;
  guardrailsConfig: GuardrailsConfig | null;
  presets: readonly PrivacyPresetSpec[];
  readOnly: boolean;
  savingGuardrails: boolean;
  saveError: string | null;
  onSaveGuardrails: (next: GuardrailsConfig) => Promise<void>;
  onOpenSettings: () => void;
}

const SENSITIVE_SCOPE_BY_NODE: Partial<Record<SecurityCheckpointId, PrivacyScope>> = {
  "ingress.sensitive": "input",
  "result.sensitive": "tool_result",
  "egress.sensitive": "output",
};

const KIND_LABELS: Record<SecurityMapNodeDto["kind"], string> = {
  P: "Platform property",
  I: "Always-on invariant",
  C: "Configurable guardrail",
  "C*": "Locked core + configurable rules",
};

export function NodeDrawer({
  node,
  guardrailsConfig,
  presets,
  readOnly,
  savingGuardrails,
  saveError,
  onSaveGuardrails,
  onOpenSettings,
}: NodeDrawerProps) {
  if (!node) {
    return (
      <section className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
        Select a checkpoint on the left to view its configuration and details.
      </section>
    );
  }
  const sensitiveScope = SENSITIVE_SCOPE_BY_NODE[node.id];

  return (
    <section className="flex flex-1 min-w-0 flex-col bg-background overflow-y-auto">
      <div className="border-b border-border px-6 py-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {KIND_LABELS[node.kind]}
            </span>
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground">
              {node.owner}
            </span>
            {node.planned && (
              <span className="rounded border border-dashed border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
                Planned
              </span>
            )}
          </div>
          <h2 className="mt-2 text-sm font-semibold text-foreground">{node.title}</h2>
          <p className="mt-0.5 text-[11px] font-mono text-muted-foreground">{node.id}</p>
        </div>
      </div>

      <div className="flex-1 space-y-5 p-6 text-xs">
        <section className="space-y-1.5">
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            What It Checks
          </h3>
          <p className="leading-relaxed text-muted-foreground">{node.description}</p>
        </section>

        {node.guards.length > 0 && (
          <section className="space-y-1.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Registered Guards
            </h3>
            <div className="flex flex-wrap gap-1.5">
              {node.guards.map((g) => (
                <span
                  key={g}
                  className="rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-foreground"
                >
                  {g}
                </span>
              ))}
            </div>
          </section>
        )}

        {node.linkedSettings && node.linkedSettings.length > 0 && (
          <section className="space-y-1.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Linked Settings
            </h3>
            <div className="space-y-1.5">
              {node.linkedSettings.map((setting) => (
                <div
                  key={setting}
                  className="flex items-center justify-between rounded-md border border-border bg-muted/20 px-2.5 py-1.5"
                >
                  <code className="font-mono text-[11px] text-foreground">{setting}</code>
                  {!setting.startsWith("policies.yaml:") && (
                    <button
                      type="button"
                      onClick={onOpenSettings}
                      className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                    >
                      Settings
                      <ExternalLink className="h-3 w-3" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}

        {sensitiveScope && guardrailsConfig && (
          <SensitiveRulesEditor
            key={node.id}
            scope={sensitiveScope}
            config={guardrailsConfig}
            presets={presets}
            readOnly={readOnly}
            saving={savingGuardrails}
            saveError={saveError}
            onSaveConfig={onSaveGuardrails}
          />
        )}
      </div>
    </section>
  );
}
