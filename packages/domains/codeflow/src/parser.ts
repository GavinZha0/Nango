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

const IDENT_START = /[A-Za-z_$]/;
const IDENT_CHAR = /[A-Za-z0-9_$]/;

// Advance past a JS string/comment starting at `i`, returning the next index, or -1 if not at one.
function skipJsTriviaOrString(src: string, i: number): number {
  const ch = src[i]!;
  const next = src[i + 1];

  // Line comment
  if (ch === "/" && next === "/") {
    let j = i + 2;
    while (j < src.length && src[j] !== "\n") j++;
    return j;
  }
  // Block comment
  if (ch === "/" && next === "*") {
    let j = i + 2;
    while (j < src.length && !(src[j] === "*" && src[j + 1] === "/")) j++;
    return j < src.length ? j + 2 : j;
  }
  // Single- or double-quoted string
  if (ch === "'" || ch === '"') {
    let j = i + 1;
    while (j < src.length) {
      if (src[j] === "\\") {
        j += 2;
        continue;
      }
      if (src[j] === ch) return j + 1;
      j++;
    }
    return j;
  }
  // Template literal (tracks nested ${...} braces)
  if (ch === "`") {
    let j = i + 1;
    while (j < src.length) {
      if (src[j] === "\\") {
        j += 2;
        continue;
      }
      if (src[j] === "`") return j + 1;
      if (src[j] === "$" && src[j + 1] === "{") {
        j += 2;
        let exprDepth = 1;
        while (j < src.length && exprDepth > 0) {
          const skipped = skipJsTriviaOrString(src, j);
          if (skipped > j) {
            j = skipped;
            continue;
          }
          if (src[j] === "{") exprDepth++;
          else if (src[j] === "}") exprDepth--;
          j++;
        }
        continue;
      }
      j++;
    }
    return j;
  }
  return -1;
}

// Find `{ ... }` bounds of top-level `export const meta = { ... }` while skipping strings and comments.
export function findExportedMetaObjectBounds(
  source: string,
): { openBraceIdx: number; closeBraceIdx: number } | null {
  let depth = 0;
  let i = 0;
  const len = source.length;
  while (i < len) {
    const skipped = skipJsTriviaOrString(source, i);
    if (skipped > i) {
      i = skipped;
      continue;
    }
    const ch = source[i]!;
    if (ch === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}") {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (depth === 0 && source.startsWith("export", i) && !IDENT_CHAR.test(source[i + 6] ?? "")) {
      const rest = source.slice(i);
      const m = /^export\s+const\s+meta\s*=\s*\{/.exec(rest);
      if (m) {
        const openBraceIdx = i + m[0].length - 1;
        let j = openBraceIdx + 1;
        let metaDepth = 1;
        while (j < len && metaDepth > 0) {
          const s = skipJsTriviaOrString(source, j);
          if (s > j) {
            j = s;
            continue;
          }
          if (source[j] === "{") metaDepth++;
          else if (source[j] === "}") metaDepth--;
          j++;
        }
        if (metaDepth === 0) {
          return { openBraceIdx, closeBraceIdx: j - 1 };
        }
        return null;
      }
    }
    i++;
  }
  return null;
}

// Lexically strip top-level `export` modifiers and reject top-level JS `import` statements
// without ever touching embedded Python code inside template literals or strings.
export function transformCodeflowSource(source: string): string {
  let out = "";
  let depth = 0;
  let i = 0;
  const len = source.length;

  while (i < len) {
    const skipped = skipJsTriviaOrString(source, i);
    if (skipped > i) {
      out += source.slice(i, skipped);
      i = skipped;
      continue;
    }

    const ch = source[i]!;
    if (ch === "{" || ch === "(" || ch === "[") {
      depth++;
      out += ch;
      i++;
      continue;
    }
    if (ch === "}" || ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      out += ch;
      i++;
      continue;
    }

    if (depth === 0 && IDENT_START.test(ch)) {
      let j = i + 1;
      while (j < len && IDENT_CHAR.test(source[j]!)) j++;
      const word = source.slice(i, j);

      if (word === "import") {
        // Reject top-level ES module `import ...` (allow nothing like import() at top-level either).
        const after = source.slice(j);
        if (/^\s*(?:[\w*{'"(])/.test(after)) {
          throw new NangoError(
            "INVALID_STATE",
            "Codeflow files cannot use import statements; use the injected `nango` primitives instead.",
          );
        }
      }

      if (word === "export") {
        const after = source.slice(j);
        if (/^\s+(?:const|let|var|async\s+function|function)\b/.test(after)) {
          // Drop the `export` keyword, keeping following whitespace for stable line numbers.
          i = j;
          continue;
        }
      }

      out += word;
      i = j;
      continue;
    }

    out += ch;
    i++;
  }

  return `${out}\nreturn { meta: typeof meta !== "undefined" ? meta : undefined, view: typeof view !== "undefined" ? view : undefined, run: typeof run === "function" ? run : undefined };`;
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
