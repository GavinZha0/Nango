import type { McpServerHealthDto } from "@nango/shared";
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { api } from "../../lib/api";

interface McpResourcesTabProps {
  serverId: string;
  resources?: McpServerHealthDto["resources"];
  resourceTemplates?: McpServerHealthDto["resourceTemplates"];
}

export function McpResourcesTab({
  serverId,
  resources = [],
  resourceTemplates = [],
}: McpResourcesTabProps) {
  const [selectedUri, setSelectedUri] = useState("");
  const [output, setOutput] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleRead(uri: string) {
    if (!uri.trim()) return;
    setSelectedUri(uri);
    setLoading(true);
    setError(null);
    try {
      const res = await api.readMcpResource(serverId, uri.trim());
      setOutput(res.result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to read resource");
      setOutput(null);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="grid min-h-0 flex-1 grid-cols-10 divide-x divide-border">
      <section className="col-span-4 flex min-h-0 flex-col">
        <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border px-2">
          <input
            value={selectedUri}
            onChange={(e) => setSelectedUri(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void handleRead(selectedUri)}
            placeholder="Resource URI (click item or type URI)"
            className="min-w-0 flex-1 rounded-md border border-border bg-card px-2 py-1 font-mono text-xs"
          />
          <button
            type="button"
            disabled={loading || !selectedUri.trim()}
            onClick={() => void handleRead(selectedUri)}
            className="rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            Read
          </button>
        </div>
        <div className="flex-1 space-y-2 overflow-y-auto p-2 text-xs">
          {resources.map((r) => (
            <button
              key={r.uri}
              type="button"
              onClick={() => void handleRead(r.uri)}
              className={`w-full rounded-md px-2.5 py-2 text-left transition ${
                selectedUri === r.uri ? "bg-accent" : "hover:bg-accent/50"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium">{r.name || r.uri}</span>
                {r.mimeType && (
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {r.mimeType}
                  </span>
                )}
              </div>
              <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                {r.uri}
              </div>
            </button>
          ))}
          {resourceTemplates.length > 0 && (
            <div className="pt-2">
              <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                URI Templates
              </div>
              {resourceTemplates.map((t) => (
                <button
                  key={t.uriTemplate}
                  type="button"
                  onClick={() => setSelectedUri(t.uriTemplate)}
                  className="w-full rounded-md px-2.5 py-2 text-left hover:bg-accent/50"
                >
                  <div className="truncate font-medium">{t.name || t.uriTemplate}</div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                    {t.uriTemplate}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </section>

      <section className="col-span-6 flex min-h-0 flex-col">
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3 text-xs font-medium">
          <span>Resource Content</span>
          {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        </div>
        <div className="flex-1 overflow-auto p-3">
          {error ? (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
              {error}
            </div>
          ) : !output ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              Select a resource or enter a URI to read
            </div>
          ) : (
            <pre className="whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-3 font-mono text-[11px] leading-relaxed">
              {JSON.stringify(output, null, 2)}
            </pre>
          )}
        </div>
      </section>
    </div>
  );
}
