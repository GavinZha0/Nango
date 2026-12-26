import { useState, type ReactNode } from "react";
import type { DiscoveredExternalAgent } from "@nango/shared";
import { ArrowLeft, Check, Copy, Globe } from "lucide-react";
import { useWorkbenchStore } from "../../store/workbench";

interface ExternalAgentInspectorProps {
  agent: DiscoveredExternalAgent;
}

function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-start gap-2 text-xs">
      <span className="w-28 shrink-0 text-muted-foreground">{label}</span>
      <div className="min-w-0 flex-1 break-words">{value}</div>
    </div>
  );
}

function CapBadge({ supported }: { supported?: boolean }) {
  return (
    <span className={supported ? "font-medium text-emerald-400" : "text-muted-foreground/60"}>
      {supported ? "Supported" : "No"}
    </span>
  );
}

export function ExternalAgentInspector({ agent }: ExternalAgentInspectorProps) {
  const selectItem = useWorkbenchStore((s) => s.selectItem);
  const [copied, setCopied] = useState(false);
  const rawJson = agent.raw ? JSON.stringify(agent.raw, null, 2) : "";

  function handleCopy() {
    if (!rawJson) return;
    void navigator.clipboard.writeText(rawJson).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }

  return (
    <main className="flex flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => selectItem(null)}
            title="Back"
            aria-label="Back to agents"
            className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
          </button>
          <Globe className="h-4 w-4 shrink-0 text-sky-400" />
          <h1 className="truncate text-sm font-semibold">{agent.name}</h1>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
            {agent.executorKind}
          </span>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className={`grid grid-cols-1 ${rawJson ? "lg:grid-cols-2" : ""}`}>
          <div className={rawJson ? "border-border/60 lg:border-r" : ""}>
            <section className="space-y-2.5 border-b border-border/60 p-4">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Basic
              </h2>
              <Row label="Agent Key" value={<span className="font-mono">{agent.key}</span>} />
              <Row label="Remote ID" value={<span className="font-mono">{agent.id}</span>} />
              {agent.discoveryUrl && (
                <Row
                  label="Discovery URL"
                  value={<span className="font-mono">{agent.discoveryUrl}</span>}
                />
              )}
              <Row
                label={agent.discoveryUrl ? "Service Endpoint" : "Endpoint"}
                value={<span className="font-mono">{agent.endpoint}</span>}
              />
              {agent.version && (
                <Row
                  label="Agent Ver."
                  value={<span className="font-mono">{agent.version}</span>}
                />
              )}
              {agent.protocolVersion && (
                <Row
                  label="Protocol Ver."
                  value={<span className="font-mono">{agent.protocolVersion}</span>}
                />
              )}
              {agent.description && (
                <Row
                  label="Description"
                  value={
                    <p className="whitespace-pre-wrap text-foreground/90">{agent.description}</p>
                  }
                />
              )}
            </section>

            <section className="space-y-2 border-b border-border/60 p-4">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Capabilities
              </h2>
              <Row
                label="Streaming"
                value={<CapBadge supported={agent.capabilities.streaming} />}
              />
              <Row label="HITL Input" value={<CapBadge supported={agent.capabilities.hitl} />} />
              <Row
                label="Async Tasks"
                value={<CapBadge supported={agent.capabilities.asyncTasks} />}
              />
              {agent.executorKind === "a2a" && (
                <>
                  <Row
                    label="Push Notify"
                    value={<CapBadge supported={agent.capabilities.pushNotifications} />}
                  />
                  <Row
                    label="Extended Card"
                    value={<CapBadge supported={agent.capabilities.extendedAgentCard} />}
                  />
                </>
              )}
            </section>

            {agent.skills && agent.skills.length > 0 && (
              <section className="space-y-2.5 p-4">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Skills ({agent.skills.length})
                </h2>
                <div className="space-y-2">
                  {agent.skills.map((skill) => (
                    <div
                      key={skill.id}
                      className="rounded-md border border-border/60 bg-card/60 p-2.5 text-xs"
                    >
                      <div className="font-medium">{skill.name}</div>
                      {skill.description && (
                        <p className="mt-1 text-muted-foreground">{skill.description}</p>
                      )}
                      {skill.tags && skill.tags.length > 0 && (
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {skill.tags.map((t) => (
                            <span
                              key={t}
                              className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                            >
                              {t}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>

          {rawJson && (
            <div className="flex flex-col lg:sticky lg:top-0 lg:h-[calc(100vh-8rem)]">
              <div className="flex items-center justify-between border-b border-border/60 bg-muted/25 px-4 py-2">
                <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {agent.executorKind === "a2a" ? "Agent Card (JSON)" : "Metadata (JSON)"}
                </span>
                <button
                  type="button"
                  onClick={handleCopy}
                  className="flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {copied ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-400" /> Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" /> Copy
                    </>
                  )}
                </button>
              </div>
              <pre className="flex-1 overflow-auto p-4 font-mono text-[11px] leading-relaxed text-foreground/90">
                {rawJson}
              </pre>
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
