import type { McpServerHealthDto } from "@nango/shared";
// MCP Server capabilities & handshake metadata dialog (opened by clicking server version).
import { X } from "lucide-react";

interface McpServerInfoDialogProps {
  serverId: string;
  health?: McpServerHealthDto;
  onClose: () => void;
}

export function McpServerInfoDialog({ serverId, health, onClose }: McpServerInfoDialogProps) {
  const caps = health?.capabilities ?? {};
  const capNames = Object.keys(caps).sort();
  const toolCount = health?.toolCount ?? 0;
  const promptCount = health?.prompts?.length ?? 0;
  const resourceCount = health?.resources?.length ?? 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-lg rounded-xl border border-border bg-background shadow-xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <h2 className="text-sm font-semibold">{serverId}</h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[75vh] space-y-4 overflow-y-auto px-5 py-4 text-xs">
          <div className="divide-y divide-border rounded-lg border border-border bg-muted/20">
            <div className="grid grid-cols-[120px_1fr] items-center px-3 py-2">
              <span className="text-muted-foreground">Server Name</span>
              <span className="truncate font-medium">{health?.serverName ?? "—"}</span>
            </div>
            <div className="grid grid-cols-[120px_1fr] items-center px-3 py-2">
              <span className="text-muted-foreground">Server Version</span>
              <span className="font-mono font-medium">{health?.serverVersion ?? "—"}</span>
            </div>
            <div className="grid grid-cols-[120px_1fr] items-center px-3 py-2">
              <span className="text-muted-foreground">MCP Version</span>
              <span className="font-mono font-medium">{health?.protocolVersion ?? "—"}</span>
            </div>
          </div>

          {health?.lastError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">
              {health.lastError}
            </div>
          )}

          <div className="flex items-center justify-center gap-4 rounded-lg border border-border bg-muted/20 px-3 py-2">
            <div>
              <span className="font-semibold">{toolCount}</span>{" "}
              <span className="text-muted-foreground">Tools</span>
            </div>
            <span className="text-muted-foreground/40">·</span>
            <div>
              <span className="font-semibold">{resourceCount}</span>{" "}
              <span className="text-muted-foreground">Resources</span>
            </div>
            <span className="text-muted-foreground/40">·</span>
            <div>
              <span className="font-semibold">{promptCount}</span>{" "}
              <span className="text-muted-foreground">Prompts</span>
            </div>
            {health?.supportsSkills && (
              <>
                <span className="text-muted-foreground/40">·</span>
                <div>
                  <span className="font-semibold">{health.skillCount ?? 0}</span>{" "}
                  <span className="text-muted-foreground">Skills</span>
                </div>
              </>
            )}
          </div>

          <div className="space-y-1.5">
            <h3 className="font-medium">Server Capabilities</h3>
            <div className="divide-y divide-border rounded-lg border border-border">
              {capNames.length === 0 ? (
                <div className="px-3 py-2 text-muted-foreground">No capabilities reported</div>
              ) : (
                capNames.map((name) => {
                  const val = caps[name];
                  const obj =
                    val && typeof val === "object" ? (val as Record<string, unknown>) : null;
                  return (
                    <div key={name} className="flex items-center justify-between px-3 py-1.5">
                      <span className="font-mono font-medium">{name}</span>
                      <div className="flex flex-wrap items-center justify-end gap-2 text-[11px]">
                        {name === "extensions" && obj && Object.keys(obj).length > 0 ? (
                          Object.keys(obj).map((k) => (
                            <span
                              key={k}
                              className="flex items-center gap-0.5 text-muted-foreground"
                            >
                              <span>{k.replace(/^io\.modelcontextprotocol\//, "")}</span>
                              <span className="text-emerald-400">✓</span>
                            </span>
                          ))
                        ) : obj && Object.keys(obj).length > 0 ? (
                          Object.entries(obj).map(([k, v]) => (
                            <span key={k} className="text-muted-foreground">
                              {k}:{" "}
                              <span className={v ? "text-emerald-400" : "text-red-400"}>
                                {typeof v === "boolean"
                                  ? v
                                    ? "✓"
                                    : "✗"
                                  : typeof v === "object" && v !== null
                                    ? "✓"
                                    : String(v)}
                              </span>
                            </span>
                          ))
                        ) : (
                          <span className="text-emerald-400">✓</span>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {health?.instructions && (
            <div className="space-y-1.5">
              <h3 className="font-medium">Server Instructions</h3>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-card p-3 font-mono text-[11px]">
                {health.instructions}
              </pre>
            </div>
          )}
        </div>

        <div className="flex justify-end border-t border-border px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
