// Static parsing & validation of .codeflow.js exports (meta, view, run) without executing run().
import { runQuickJsScript } from "@nango/domain-sandbox";
import {
  A2UI_CANVAS_DISPLAY_SET,
  A2UI_SPEC_VERSION,
  NANGO_A2UI_CATALOG_ID,
  NangoError,
  validateA2uiMessages,
  type A2uiComponentEntry,
  type CodeflowMeta,
  type ParsedCodeflowSource,
} from "@nango/shared";
import { z } from "zod";

const CodeflowInputSpecSchema = z.object({
  type: z.enum(["date", "dateRange", "enum", "multiEnum", "number", "string"]),
  label: z.string().min(1),
  default: z.unknown().optional(),
  options: z.array(z.string()).optional(),
  required: z.boolean().optional(),
});

const CodeflowMetaSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  version: z.number().int().positive().optional(),
  inputs: z.record(z.string(), CodeflowInputSpecSchema).optional(),
});

// Strip top-level `export` modifiers so the file evaluates inside an isolated QuickJS IIFE.
export function transformCodeflowSource(source: string): string {
  if (/^\s*import\s+/m.test(source)) {
    throw new NangoError(
      "INVALID_STATE",
      "Codeflow files cannot use import statements; use the injected `nango` primitives instead.",
    );
  }
  const stripped = source.replace(
    /(^|;)\s*export\s+(?=(?:const|let|var|async\s+function|function)\b)/gm,
    "$1 ",
  );
  return `${stripped}\nreturn { meta: typeof meta !== "undefined" ? meta : undefined, view: typeof view !== "undefined" ? view : undefined, run: typeof run === "function" ? run : undefined };`;
}

export async function parseCodeflowSource(source: string): Promise<ParsedCodeflowSource> {
  const body = transformCodeflowSource(source);
  const checkScript = `const __mod = (() => {\n${body}\n})();\nreturn { meta: __mod.meta, view: __mod.view, hasRun: typeof __mod.run === "function" };`;
  const evalRes = await runQuickJsScript(checkScript, {}, { timeoutMs: 1_500, memoryLimitMb: 16 });
  if (!evalRes.ok) {
    throw new NangoError("INVALID_STATE", `Codeflow parse error: ${evalRes.error ?? "unknown"}`);
  }

  const raw = evalRes.value as { meta?: unknown; view?: unknown; hasRun?: boolean } | undefined;
  if (!raw?.hasRun) {
    throw new NangoError(
      "INVALID_STATE",
      "Codeflow must export an async `run(inputs, nango)` function.",
    );
  }

  const parsedMeta = CodeflowMetaSchema.safeParse(raw.meta);
  if (!parsedMeta.success) {
    const issue = parsedMeta.error.issues[0];
    throw new NangoError(
      "INVALID_STATE",
      `Invalid codeflow meta (${issue?.path.join(".") || "meta"}): ${issue?.message ?? "invalid"}`,
    );
  }

  let view: A2uiComponentEntry[] | undefined;
  if (raw.view !== undefined) {
    if (!Array.isArray(raw.view) || raw.view.length === 0) {
      throw new NangoError(
        "INVALID_STATE",
        "Codeflow `view` must be a non-empty array of A2UI components.",
      );
    }
    const checked = validateA2uiMessages(
      [
        {
          version: A2UI_SPEC_VERSION,
          createSurface: {
            surfaceId: "codeflow_view",
            catalogId: NANGO_A2UI_CATALOG_ID,
            components: raw.view as A2uiComponentEntry[],
          },
        },
      ],
      A2UI_CANVAS_DISPLAY_SET,
      { fallbackSurfaceId: "codeflow_view" },
    );
    if (!checked.ok) {
      throw new NangoError("INVALID_STATE", `Invalid codeflow view: ${checked.errors.join("; ")}`);
    }
    view = raw.view as A2uiComponentEntry[];
  }

  return {
    meta: parsedMeta.data as CodeflowMeta,
    ...(view ? { view } : {}),
  };
}

export function resolveCodeflowInputs(
  meta: CodeflowMeta,
  overrides?: Record<string, unknown>,
): Record<string, unknown> {
  const resolved: Record<string, unknown> = {};
  const specs = meta.inputs ?? {};
  for (const [key, spec] of Object.entries(specs)) {
    const val =
      overrides && key in overrides && overrides[key] !== undefined ? overrides[key] : spec.default;
    if (val === undefined && spec.required) {
      throw new NangoError("INVALID_STATE", `Missing required codeflow input '${key}'.`);
    }
    if (val !== undefined) resolved[key] = val;
  }
  if (overrides) {
    for (const [key, val] of Object.entries(overrides)) {
      if (!(key in resolved) && val !== undefined) resolved[key] = val;
    }
  }
  return resolved;
}
