// Lightweight recursive JSON Schema form for MCP tool parameters (zero external form deps).
import { useState } from "react";
import { RequiredStar } from "../shared/RequiredStar";

interface JsonSchemaNode {
  type?: string | string[];
  title?: string;
  description?: string;
  enum?: unknown[];
  default?: unknown;
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  items?: JsonSchemaNode;
  anyOf?: JsonSchemaNode[];
}

function normalizeSchema(node: JsonSchemaNode): JsonSchemaNode {
  if (Array.isArray(node.anyOf) && node.anyOf.length === 2) {
    const nonNull = node.anyOf.find((s) => s.type !== "null");
    if (nonNull) return { ...node, ...nonNull, anyOf: undefined };
  }
  return node;
}

function primaryType(node: JsonSchemaNode): string {
  if (Array.isArray(node.type)) {
    return node.type.find((t) => t !== "null") ?? "string";
  }
  if (node.type) return node.type;
  if (node.properties) return "object";
  if (node.items) return "array";
  return "string";
}

interface SchemaFormProps {
  schema: Record<string, unknown>;
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
}

export function SchemaForm({ schema, value, onChange }: SchemaFormProps) {
  const root = normalizeSchema(schema as JsonSchemaNode);
  const props = root.properties ?? {};
  const required = new Set(root.required ?? []);
  const entries = Object.entries(props);

  if (entries.length === 0) {
    return (
      <div className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
        This tool takes no parameters.
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {entries.map(([key, rawNode]) => {
        const node = normalizeSchema(rawNode);
        const type = primaryType(node);
        const isReq = required.has(key);
        const cur = value[key];

        const setField = (v: unknown) => {
          const next = { ...value };
          if (v === undefined || v === "") delete next[key];
          else next[key] = v;
          onChange(next);
        };

        return (
          <div key={key} className="space-y-1">
            <label className="flex items-center gap-1 text-xs font-medium">
              <span className="font-mono">{node.title ?? key}</span>
              {isReq && <RequiredStar />}
              <span className="ml-auto font-mono text-[10px] text-muted-foreground">{type}</span>
            </label>
            {node.description && (
              <p className="text-[11px] text-muted-foreground">{node.description}</p>
            )}

            {Array.isArray(node.enum) ? (
              <select
                value={cur === undefined ? "" : String(cur)}
                onChange={(e) => setField(e.target.value || undefined)}
                className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
              >
                <option value="">Select…</option>
                {node.enum.map((opt) => (
                  <option key={String(opt)} value={String(opt)}>
                    {String(opt)}
                  </option>
                ))}
              </select>
            ) : type === "boolean" ? (
              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={Boolean(cur)}
                  onChange={(e) => setField(e.target.checked)}
                />
                <span className="text-muted-foreground">{cur ? "true" : "false"}</span>
              </label>
            ) : type === "number" || type === "integer" ? (
              <input
                type="number"
                step={type === "integer" ? 1 : "any"}
                value={cur === undefined ? "" : String(cur)}
                onChange={(e) => {
                  if (e.target.value === "") setField(undefined);
                  else setField(Number(e.target.value));
                }}
                placeholder={node.default !== undefined ? String(node.default) : ""}
                className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-xs"
              />
            ) : type === "object" || type === "array" ? (
              <JsonFieldInput
                value={cur}
                placeholder={type === "array" ? "[]" : "{}"}
                onChange={setField}
              />
            ) : (
              <input
                type="text"
                value={cur === undefined ? "" : String(cur)}
                onChange={(e) => setField(e.target.value)}
                placeholder={node.default !== undefined ? String(node.default) : ""}
                className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

function JsonFieldInput({
  value,
  placeholder,
  onChange,
}: {
  value: unknown;
  placeholder: string;
  onChange: (next: unknown) => void;
}) {
  const serialized = value === undefined ? "" : JSON.stringify(value, null, 2);
  const [draft, setDraft] = useState<{ base: string; text: string; invalid: boolean } | null>(null);
  const text = draft && draft.base === serialized ? draft.text : serialized;
  const invalid = draft && draft.base === serialized ? draft.invalid : false;

  return (
    <textarea
      rows={3}
      value={text}
      placeholder={placeholder}
      onChange={(e) => {
        const next = e.target.value;
        if (!next.trim()) {
          setDraft(null);
          onChange(undefined);
          return;
        }
        try {
          const parsed = JSON.parse(next);
          setDraft({ base: JSON.stringify(parsed, null, 2), text: next, invalid: false });
          onChange(parsed);
        } catch {
          setDraft({ base: serialized, text: next, invalid: true });
        }
      }}
      className={`w-full rounded-md border bg-card px-2.5 py-1.5 font-mono text-xs ${
        invalid ? "border-destructive" : "border-border"
      }`}
    />
  );
}
