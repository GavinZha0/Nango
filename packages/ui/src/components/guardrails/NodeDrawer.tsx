import { useEffect, useState } from "react";
import { ExternalLink, X } from "lucide-react";
import type {
  GuardrailsConfig,
  PrivacyPresetSpec,
  PrivacyScope,
  SecurityCheckpointId,
} from "@nango/shared";
import { api, type SecurityAuditEventDto, type SecurityMapNodeDto } from "../../lib/api";
import { SensitiveRulesEditor } from "./SensitiveRulesEditor";

interface NodeDrawerProps {
  node: SecurityMapNodeDto | null;
  guardrailsConfig: GuardrailsConfig | null;
  presets: readonly PrivacyPresetSpec[];
  readOnly: boolean;
  savingGuardrails: boolean;
  saveError: string | null;
  onSaveGuardrails: (next: GuardrailsConfig) => Promise<void>;
  onClose: () => void;
  onOpenSettings: () => void;
  onViewAllAudit: (nodeId: SecurityCheckpointId) => void;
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
  onClose,
  onOpenSettings,
  onViewAllAudit,
}: NodeDrawerProps) {
  const [recentHits, setRecentHits] = useState<SecurityAuditEventDto[]>([]);
  const [loadedNodeId, setLoadedNodeId] = useState<SecurityCheckpointId | null>(null);

  useEffect(() => {
    if (!node) return;
    let active = true;
    const targetId = node.id;
    api
      .listSecurityAudit({ nodeId: targetId, limit: 10 })
      .then((res) => {
        if (active) {
          setRecentHits(res.events);
          setLoadedNodeId(targetId);
        }
      })
      .catch(() => {
        if (active) {
          setRecentHits([]);
          setLoadedNodeId(targetId);
        }
      });
    return () => {
      active = false;
    };
  }, [node]);

  if (!node) return null;
  const loadingHits = loadedNodeId !== node.id;
  const sensitiveScope = SENSITIVE_SCOPE_BY_NODE[node.id];

  return (
    <aside className="flex w-full max-w-[420px] flex-shrink-0 flex-col border-l border-border bg-background overflow-y-auto">
      <div className="flex items-start justify-between gap-3 border-b border-border p-4">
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
        <button
          type="button"
          onClick={onClose}
          title="Close"
          className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 space-y-5 p-4 text-xs">
        <section className="space-y-1.5">
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Current State
          </h3>
          <div className="rounded-lg border border-border bg-muted/20 p-3 space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Status</span>
              <span className="font-medium text-foreground">{node.summary}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Hits (24h)</span>
              <span className="font-mono font-semibold text-foreground">{node.hits24h}</span>
            </div>
          </div>
        </section>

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

        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Recent Hits
            </h3>
            <button
              type="button"
              onClick={() => onViewAllAudit(node.id)}
              className="text-[11px] text-primary hover:underline"
            >
              View all
            </button>
          </div>
          {loadingHits ? (
            <p className="text-muted-foreground">Loading...</p>
          ) : recentHits.length === 0 ? (
            <p className="rounded-md border border-border/60 bg-muted/15 p-3 text-muted-foreground">
              No recent hits for this checkpoint.
            </p>
          ) : (
            <div className="space-y-1.5">
              {recentHits.map((ev) => (
                <div
                  key={ev.id}
                  className="rounded-md border border-border/70 bg-muted/20 p-2.5 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] font-medium text-foreground truncate">
                      {ev.ruleOrGuard ?? ev.toolName ?? ev.eventType}
                    </span>
                    <span
                      className={`text-[10px] font-semibold uppercase ${
                        ev.action === "deny" ? "text-destructive" : "text-amber-500"
                      }`}
                    >
                      {ev.action}
                    </span>
                  </div>
                  <p className="text-[11px] text-muted-foreground line-clamp-2">{ev.summary}</p>
                  <p className="text-[10px] font-mono text-muted-foreground/80">
                    {new Date(ev.createdAt).toLocaleString()} · {ev.userId}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
}
