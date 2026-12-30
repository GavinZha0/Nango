import type { McpServerHealthDto } from "@nango/shared";
import { useMemo, useState } from "react";
import { Loader2, Play } from "lucide-react";
import { api } from "../../lib/api";
import { SchemaForm } from "./SchemaForm";

interface McpPromptsTabProps {
  serverId: string;
  prompts?: McpServerHealthDto["prompts"];
}

export function McpPromptsTab({ serverId, prompts = [] }: McpPromptsTabProps) {
  const [selectedName, setSelectedName] = useState<string | null>(prompts[0]?.name ?? null);
  const [args, setArgs] = useState<Record<string, unknown>>({});
  const [output, setOutput] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedPrompt = useMemo(
    () => prompts.find((p) => p.name === selectedName) ?? prompts[0] ?? null,
    [prompts, selectedName],
  );

  const selectedPromptSchema = useMemo(() => {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const arg of selectedPrompt?.arguments ?? []) {
      properties[arg.name] = {
        type: "string",
        ...(arg.description ? { description: arg.description } : {}),
      };
      if (arg.required) required.push(arg.name);
    }
    return { type: "object", properties, ...(required.length ? { required } : {}) };
  }, [selectedPrompt]);

  async function handleRender() {
    if (!selectedPrompt) return;
    setLoading(true);
    setError(null);
    try {
      const stringArgs: Record<string, string> = {};
      for (const [k, v] of Object.entries(args)) {
        if (v !== undefined && v !== "") stringArgs[k] = String(v);
      }
      const res = await api.getMcpPrompt(serverId, selectedPrompt.name, stringArgs);
      setOutput(res.result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to render prompt");
      setOutput(null);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="grid min-h-0 flex-1 grid-cols-10 divide-x divide-border">
      <section className="col-span-3 flex min-h-0 flex-col space-y-1 overflow-y-auto p-2">
        {prompts.map((p) => (
          <button
            key={p.name}
            type="button"
            onClick={() => {
              setSelectedName(p.name);
              setArgs({});
              setOutput(null);
              setError(null);
            }}
            className={`w-full rounded-md px-2.5 py-2 text-left text-xs transition ${
              selectedPrompt?.name === p.name ? "bg-accent" : "hover:bg-accent/50"
            }`}
          >
            <div className="truncate font-mono font-medium">{p.name}</div>
            {p.description && (
              <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                {p.description}
              </p>
            )}
          </button>
        ))}
      </section>

      <section className="col-span-3 flex min-h-0 flex-col">
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3 text-xs font-medium">
          <span>Arguments</span>
          <button
            type="button"
            disabled={!selectedPrompt || loading}
            onClick={() => void handleRender()}
            className="flex items-center gap-1 rounded-md bg-primary px-2.5 py-0.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
            <span>Render</span>
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-3">
          {selectedPrompt ? (
            <SchemaForm
              key={selectedPrompt.name}
              schema={selectedPromptSchema}
              value={args}
              onChange={setArgs}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              Select a prompt
            </div>
          )}
        </div>
      </section>

      <section className="col-span-4 flex min-h-0 flex-col">
        <div className="flex h-9 shrink-0 items-center border-b border-border px-3 text-xs font-medium">
          Rendered Messages
        </div>
        <div className="flex-1 overflow-auto p-3">
          {error ? (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
              {error}
            </div>
          ) : !output ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              Click Render to inspect prompt messages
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
