// Canvas deliverable tools: render_markdown, render_code, render_html, edit_html, render_table, render_image, render_report.
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import type { ParquetSlotCache } from "@nango/domain-datasource";
import type { BlobStore, KernelStore } from "@nango/kernel";
import {
  A2UI_CANVAS_DISPLAY_COMPONENTS,
  A2UI_CANVAS_DISPLAY_SET,
  A2UI_SPEC_VERSION,
  DEFAULT_USER_ID,
  EXCLUSIVE_CANVAS_BLOCK_KINDS,
  NANGO_A2UI_CATALOG_ID,
  applySlideEdit,
  createId,
  mergeA2uiMessages,
  toolError,
  toolOk,
  validateA2uiMessages,
  type A2uiBlockPayload,
  type CanonicalEvent,
  type CanvasBlock,
  type CanvasBlockKind,
  type CanvasItem,
  type CanvasUpsertPayload,
  type CapabilityGrant,
  type CardListItem,
  type ChartBlockPayload,
  type ImageBlockPayload,
  type McpAppBlockPayload,
  type McpAppCspMeta,
  type PromptBlock,
  type SlidesBlockPayload,
  type SlidesDeckDoc,
  type TableBlockPayload,
  type TableColumnSchema,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";
import { z } from "zod";
import type { SandboxOutputRegistry } from "./sandbox-outputs.js";

const MAX_CODE_BYTES = 256 * 1024;
const MAX_HTML_BYTES = 1024 * 1024;
const MAX_MARKDOWN_BYTES = 512 * 1024;
const MAX_REPORT_BLOCKS = 20;
const MAX_TABLE_ROWS = 300;
const MAX_TABLE_BYTES = 1024 * 1024;
const MAX_CHART_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const IMAGE_EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

const CardListItemSchema = z.object({
  index: z.number().int().positive().optional(),
  sourceKind: z.enum(["web", "kb", "sql", "file"]).optional(),
  title: z.string().min(1),
  url: z.string().optional(),
  subtitle: z.string().optional(),
  snippet: z.string().optional(),
  meta: z.string().optional(),
  image: z.string().optional(),
});

const TableColumnSchemaZ = z.object({
  name: z.string().min(1),
  label: z.string().optional(),
  type: z.string().optional(),
  format: z.enum(["text", "number", "integer", "percent", "date", "boolean"]).optional(),
});

const RenderMarkdownSchema = z.object({
  title: z.string().trim().min(1).max(200),
  markdown: z.string().min(1),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});

const RenderCodeSchema = z.object({
  title: z.string().trim().min(1).max(200),
  language: z.string().trim().min(1).max(60),
  code: z.string().min(1),
  filename: z.string().trim().min(1).max(200).optional(),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});

const RenderHtmlSchema = z.object({
  title: z.string().trim().min(1).max(200),
  html: z.string().min(1),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});

const EditHtmlSchema = z.object({
  itemId: z.string().trim().min(1).max(120),
  edits: z
    .array(
      z.object({
        find: z.string().min(1),
        replace: z.string(),
      }),
    )
    .min(1),
  blockId: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().min(1).max(200).optional(),
});

const RenderTableSchema = z.object({
  title: z.string().trim().min(1).max(200),
  columns: z.array(TableColumnSchemaZ).optional(),
  rows: z.array(z.record(z.string(), z.unknown())).optional(),
  datasetRef: z.string().trim().min(1).max(128).optional(),
  ref: z.string().trim().min(1).max(128).optional(),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});

const RenderImageSchema = z.object({
  title: z.string().trim().min(1).max(200),
  ref: z.string().trim().min(1).max(128).optional(),
  path: z.string().trim().min(1).max(500).optional(),
  alt: z.string().max(300).optional(),
  caption: z.string().max(500).optional(),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});

const PlotlyFigureSchema = z.object({
  data: z.array(z.record(z.string(), z.unknown())).min(1),
  layout: z.record(z.string(), z.unknown()).optional(),
});

const RenderChartSchema = z.object({
  title: z.string().trim().min(1).max(200),
  option: z.record(z.string(), z.unknown()).optional(),
  figure: PlotlyFigureSchema.optional(),
  ref: z.string().trim().min(1).max(128).optional(),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});

const SlideItemSchemaZ = z.object({
  id: z.string().trim().min(1).max(64),
  title: z.string().max(200).optional(),
  subtitle: z.string().max(300).optional(),
  layout: z.enum(["title", "content", "two-column", "metrics", "code"]).optional(),
  body: z.string().optional(),
  bullets: z.array(z.string()).optional(),
  columns: z
    .array(
      z.object({
        title: z.string().optional(),
        body: z.string().optional(),
        bullets: z.array(z.string()).optional(),
      }),
    )
    .optional(),
  metrics: z
    .array(
      z.object({
        label: z.string().min(1),
        value: z.string().min(1),
        delta: z.string().optional(),
      }),
    )
    .optional(),
  code: z.object({ language: z.string().optional(), code: z.string() }).optional(),
  notes: z.string().optional(),
});

const RenderSlidesSchema = z.object({
  title: z.string().trim().min(1).max(200),
  subtitle: z.string().max(300).optional(),
  slides: z.array(SlideItemSchemaZ).min(1).max(60),
  itemId: z.string().trim().min(1).max(120).optional(),
});

const EditSlidesSchema = z.object({
  itemId: z.string().trim().min(1).max(120),
  action: z.enum(["insert", "replace", "delete"]),
  targetSlideIds: z.array(z.string().min(1)).optional(),
  slides: z.array(SlideItemSchemaZ).optional(),
  blockId: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().min(1).max(200).optional(),
});

const RenderUiSchema = z.object({
  title: z.string().trim().min(1).max(200),
  messages: z.array(z.record(z.string(), z.unknown())).min(1),
  itemId: z.string().trim().min(1).max(120).optional(),
});

const ReportBlockInputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("markdown"),
    blockId: z.string().trim().min(1).max(120).optional(),
    markdown: z.string().min(1),
  }),
  z.object({
    kind: z.literal("code"),
    blockId: z.string().trim().min(1).max(120).optional(),
    language: z.string().trim().min(1).max(60),
    code: z.string().min(1),
    filename: z.string().trim().min(1).max(200).optional(),
  }),
  z.object({
    kind: z.literal("html"),
    blockId: z.string().trim().min(1).max(120).optional(),
    html: z.string().min(1),
  }),
  z.object({
    kind: z.literal("card_list"),
    blockId: z.string().trim().min(1).max(120).optional(),
    cards: z.array(CardListItemSchema).min(1),
  }),
  z.object({
    kind: z.literal("table"),
    blockId: z.string().trim().min(1).max(120).optional(),
    columns: z.array(TableColumnSchemaZ).optional(),
    rows: z.array(z.record(z.string(), z.unknown())).optional(),
    datasetRef: z.string().trim().min(1).max(128).optional(),
    ref: z.string().trim().min(1).max(128).optional(),
  }),
  z.object({
    kind: z.literal("image"),
    blockId: z.string().trim().min(1).max(120).optional(),
    ref: z.string().trim().min(1).max(128).optional(),
    path: z.string().trim().min(1).max(500).optional(),
    alt: z.string().max(300).optional(),
    caption: z.string().max(500).optional(),
  }),
  z.object({
    kind: z.literal("chart"),
    blockId: z.string().trim().min(1).max(120).optional(),
    option: z.record(z.string(), z.unknown()).optional(),
    figure: PlotlyFigureSchema.optional(),
    ref: z.string().trim().min(1).max(128).optional(),
  }),
]);

const RenderReportSchema = z.object({
  title: z.string().trim().min(1).max(200),
  blocks: z.array(ReportBlockInputSchema).min(1).max(MAX_REPORT_BLOCKS),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});

export interface CanvasToolProviderOptions {
  store: KernelStore;
  blobs: BlobStore;
  emitEvent: (event: CanonicalEvent) => void;
  parquetCache?: ParquetSlotCache;
  sandboxOutputs?: SandboxOutputRegistry;
  spaceDir?: string;
  dataDir?: string;
}

function summarizeBlocks(blocks: readonly CanvasBlock[]): string {
  if (blocks.length === 1) {
    const b = blocks[0]!;
    if (b.kind === "code") {
      const p = b.payload as { language?: string; filename?: string } | undefined;
      return p?.filename ? `${p.filename} · ${p.language ?? "code"}` : (p?.language ?? "code");
    }
    if (b.kind === "table") {
      const p = b.payload as Partial<TableBlockPayload> | undefined;
      const rows = p?.totalRows ?? p?.rows?.length ?? 0;
      const cols = p?.columns?.length ?? 0;
      const base = `${rows.toLocaleString()} rows × ${cols} cols`;
      return p?.datasetRef ? `${p.datasetRef} · ${base}` : base;
    }
    if (b.kind === "slides") {
      const p = b.payload as Partial<SlidesBlockPayload> | undefined;
      const n = p?.doc?.slides?.length ?? 0;
      return `${n} slide${n === 1 ? "" : "s"}`;
    }
    if (b.kind === "mcp-app") {
      const p = b.payload as Partial<McpAppBlockPayload> | undefined;
      return p?.serverId ? `mcp-app · ${p.serverId}` : "mcp-app";
    }
    if (b.kind === "a2ui") {
      const p = b.payload as Partial<A2uiBlockPayload> | undefined;
      return p?.surfaceId ? `a2ui · ${p.surfaceId}` : "a2ui";
    }
    if (b.kind === "chart") {
      const p = b.payload as Partial<ChartBlockPayload> | undefined;
      if (p?.engine === "plotly") {
        const n = p.figure?.data?.length ?? 0;
        return `plotly · ${n} trace${n === 1 ? "" : "s"}`;
      }
      const series = (p?.option as { series?: unknown } | undefined)?.series;
      const n = Array.isArray(series) ? series.length : series ? 1 : 0;
      return n > 0 ? `echarts · ${n} series` : "echarts";
    }
    if (b.kind === "image") {
      const p = b.payload as Partial<ImageBlockPayload> | undefined;
      return p?.caption ?? p?.alt ?? "image";
    }
    if (b.kind === "card_list") {
      const p = b.payload as { cards?: CardListItem[] } | undefined;
      const n = p?.cards?.length ?? 0;
      return `${n} item${n === 1 ? "" : "s"}`;
    }
    return b.kind;
  }
  const uniqueKinds = [...new Set(blocks.map((b) => b.kind))];
  return `${blocks.length} blocks · ${uniqueKinds.join(", ")}`;
}

function inferColumnsFromRows(rows: readonly Record<string, unknown>[]): TableColumnSchema[] {
  const keys = new Set<string>();
  for (const row of rows.slice(0, 20)) {
    for (const k of Object.keys(row)) keys.add(k);
  }
  return [...keys].map((name) => {
    const sample = rows.find((r) => r[name] !== null && r[name] !== undefined)?.[name];
    let format: TableColumnSchema["format"];
    if (typeof sample === "boolean") format = "boolean";
    else if (typeof sample === "number") format = Number.isInteger(sample) ? "integer" : "number";
    return { name, ...(format ? { format } : {}) };
  });
}

function capRowsToByteBudget(
  rows: readonly Record<string, unknown>[],
  maxRows: number,
  maxBytes: number,
): { rows: Record<string, unknown>[]; capped: boolean } {
  const out: Record<string, unknown>[] = [];
  let bytes = 2;
  let capped = rows.length > maxRows;
  const limit = Math.min(rows.length, maxRows);
  for (let i = 0; i < limit; i++) {
    const row = rows[i]!;
    const rowBytes = Buffer.byteLength(JSON.stringify(row), "utf8") + 1;
    if (out.length > 0 && bytes + rowBytes > maxBytes) {
      capped = true;
      break;
    }
    out.push(row);
    bytes += rowBytes;
  }
  return { rows: out, capped };
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

const JS_FN_STRING_RE = /^\s*(?:async\s+)?(?:function\s*\(|\(?[\w,\s]*\)?\s*=>)/;
const REMOTE_URL_RE = /(?:^|image:\/\/)\s*(?:https?:)?\/\//i;
const IMAGE_PROP_KEYS = new Set(["image", "icon", "symbol"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// SECURITY: ECharts options must be pure JSON with no function strings or remote resource URLs.
export function validateEChartsOption(
  option: Record<string, unknown>,
): { ok: true } | { ok: false; error: string } {
  const walk = (node: unknown, path: string, depth: number): string | null => {
    if (depth > 20) return `ECharts option exceeds max nesting depth at '${path}'.`;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const err = walk(node[i], `${path}[${i}]`, depth + 1);
        if (err) return err;
      }
      return null;
    }
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (FORBIDDEN_KEYS.has(k)) {
          return `Forbidden key '${k}' in ECharts option at '${path}'.`;
        }
        const nextPath = path ? `${path}.${k}` : k;
        if (typeof v === "string") {
          if (JS_FN_STRING_RE.test(v)) {
            return `Function string not allowed in ECharts option at '${nextPath}'. Use JSON templates instead.`;
          }
          if (IMAGE_PROP_KEYS.has(k.toLowerCase()) && REMOTE_URL_RE.test(v)) {
            return `Remote URL not allowed in ECharts option at '${nextPath}'.`;
          }
        } else {
          const err = walk(v, nextPath, depth + 1);
          if (err) return err;
        }
      }
    }
    return null;
  };
  const err = walk(option, "option", 0);
  return err ? { ok: false, error: err } : { ok: true };
}

export function applyHtmlEdits(
  html: string,
  edits: ReadonlyArray<{ find: string; replace: string }>,
): { ok: true; html: string } | { ok: false; error: string } {
  let next = html;
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!;
    const first = next.indexOf(edit.find);
    if (first === -1) {
      return { ok: false, error: `Edit #${i + 1}: target snippet not found in HTML document.` };
    }
    const second = next.indexOf(edit.find, first + edit.find.length);
    if (second !== -1) {
      return {
        ok: false,
        error: `Edit #${i + 1}: target snippet matched multiple times; include more surrounding context.`,
      };
    }
    next = next.slice(0, first) + edit.replace + next.slice(first + edit.find.length);
  }
  return { ok: true, html: next };
}

export class CanvasToolProvider implements ToolProvider {
  readonly namespace = "canvas";
  private readonly store: KernelStore;
  private readonly blobs: BlobStore;
  private readonly emitEvent: (event: CanonicalEvent) => void;
  private readonly parquetCache?: ParquetSlotCache;
  private readonly sandboxOutputs?: SandboxOutputRegistry;
  private readonly spaceDir?: string;
  private readonly dataDir?: string;

  constructor(opts: CanvasToolProviderOptions) {
    this.store = opts.store;
    this.blobs = opts.blobs;
    this.emitEvent = opts.emitEvent;
    this.parquetCache = opts.parquetCache;
    this.sandboxOutputs = opts.sandboxOutputs;
    this.spaceDir = opts.spaceDir;
    this.dataDir = opts.dataDir;
  }

  async listTools(caps: CapabilityGrant): Promise<ToolDefinition[]> {
    const tools: ToolDefinition[] = [
      {
        name: "render_markdown",
        description:
          "Display a standalone Markdown document in the Canvas panel. Pass itemId to update an existing card (or mode='append' to add a section).",
        inputSchema: z.toJSONSchema(RenderMarkdownSchema) as Record<string, unknown>,
      },
      {
        name: "render_code",
        description:
          "Display a code deliverable (script, query, config, snippet) in the Canvas panel. Max 256 KB. Pass itemId to replace in place.",
        inputSchema: z.toJSONSchema(RenderCodeSchema) as Record<string, unknown>,
      },
      {
        name: "render_html",
        description:
          "Display a standalone sandboxed HTML document in the Canvas panel. Max 1 MB. Pass itemId to replace in place, or use edit_html for incremental edits.",
        inputSchema: z.toJSONSchema(RenderHtmlSchema) as Record<string, unknown>,
      },
      {
        name: "edit_html",
        description:
          "Patch an existing Canvas HTML block incrementally using exact single-match { find, replace } edits without resending the full document.",
        inputSchema: z.toJSONSchema(EditHtmlSchema) as Record<string, unknown>,
      },
      {
        name: "render_table",
        description:
          "Display a tabular deliverable in the Canvas panel from inline rows, an extracted datasetRef, or a sandbox output ref (displays up to 300 rows / 1 MB; full dataset CSV export available).",
        inputSchema: z.toJSONSchema(RenderTableSchema) as Record<string, unknown>,
      },
      {
        name: "render_image",
        description:
          "Display an image deliverable in the Canvas panel from a sandbox output ref or a workspace image file path (remote URLs are forbidden).",
        inputSchema: z.toJSONSchema(RenderImageSchema) as Record<string, unknown>,
      },
      {
        name: "render_chart",
        description:
          "Display an interactive chart in the Canvas panel using an ECharts JSON `option`, a Plotly `figure` ({ data, layout }), or a sandbox `emit_chart` output `ref`.",
        inputSchema: z.toJSONSchema(RenderChartSchema) as Record<string, unknown>,
      },
      {
        name: "render_slides",
        description:
          "Display an interactive presentation slide deck in the Canvas panel. Pass itemId to replace an existing deck, or use edit_slides for incremental edits.",
        inputSchema: z.toJSONSchema(RenderSlidesSchema) as Record<string, unknown>,
      },
      {
        name: "edit_slides",
        description:
          "Incrementally insert, replace, or delete slides in an existing Canvas slide deck while preserving slide IDs.",
        inputSchema: z.toJSONSchema(EditSlidesSchema) as Record<string, unknown>,
      },
      {
        name: "render_report",
        description:
          "Display a composite multi-block report (combining markdown, code, html, table, image, and card_list blocks) in a single Canvas card.",
        inputSchema: z.toJSONSchema(RenderReportSchema) as Record<string, unknown>,
      },
    ];

    if (caps.a2ui) {
      tools.push({
        name: "render_ui",
        description:
          "Display or incrementally update an A2UI v1.0 declarative UI surface in Canvas using createSurface, updateComponents, updateDataModel, or deleteSurface messages.",
        inputSchema: z.toJSONSchema(RenderUiSchema) as Record<string, unknown>,
      });
    }
    return tools;
  }

  promptBlocks(_caps: CapabilityGrant, mountedTools: ReadonlySet<string>): PromptBlock[] {
    if (
      !mountedTools.has("render_code") &&
      !mountedTools.has("render_html") &&
      !mountedTools.has("render_markdown") &&
      !mountedTools.has("render_table") &&
      !mountedTools.has("render_image") &&
      !mountedTools.has("render_chart") &&
      !mountedTools.has("render_report")
    ) {
      return [];
    }
    const blocks: PromptBlock[] = [
      {
        id: "canvas-placement",
        slot: "outcomes",
        placement: "system",
        title: "Canvas Deliverables",
        text: [
          "Keep prose, explanations, short inline code blocks, and small Markdown tables (<= 10 rows and <= 6 columns) in chat.",
          "Raw tool outputs (SQL extractions, sandbox outputs) stay in chat tool cards; use Canvas tools for deliverables the user wants to inspect or keep:",
          "- `render_chart`: interactive ECharts business/topology charts (`option`) or Plotly scientific/ML charts (`figure` or sandbox `emit_chart` `ref`).",
          "- `render_table`: tabular answers (> 10 rows or > 6 columns) or aggregated results from `datasetRef`, sandbox `ref`, or inline rows.",
          "- `render_image`: deliverable plots/images from a sandbox output `ref` or workspace file path (never remote URLs).",
          "- `render_code`: standalone scripts, queries, or configs (writing to disk still uses file tools).",
          "- `render_html`: standalone interactive HTML pages; use `edit_html` for subsequent incremental edits instead of resending the full document.",
          "- `render_markdown`: standalone long-form documents.",
          "- `render_report`: composite deliverables combining multiple blocks (markdown, chart, table, image, code, html, card_list) in one card.",
          'Pass `itemId` to update an existing Canvas card in place (or `mode: "append"` to append blocks) instead of creating duplicate cards.',
        ].join("\n"),
      },
    ];

    if (mountedTools.has("render_ui")) {
      blocks.push({
        id: "a2ui-catalog",
        slot: "outcomes",
        placement: "system",
        title: "A2UI v1.0 Surface Catalog",
        text: [
          `Use \`render_ui\` with A2UI ${A2UI_SPEC_VERSION} messages (\`createSurface\`, \`updateComponents\`, \`updateDataModel\`, \`deleteSurface\`) and JSON Pointer bindings (\`{"@path": "/..."}\`).`,
          `Allowed Canvas components (${A2UI_CANVAS_DISPLAY_COMPONENTS.length}): ${A2UI_CANVAS_DISPLAY_COMPONENTS.join(", ")}.`,
          "Custom components: `Chart` ({ option }), `PlotlyChart` ({ figure }), `DataTable` ({ columns, rows, totalRows }), `KpiCard` ({ label, value, delta?, trend? }).",
          "For interactive user input forms, use `ask(kind='form', a2ui={ messages })` in chat rather than `render_ui`.",
        ].join("\n"),
      });
    }

    return blocks;
  }

  private async resolveTablePayload(
    ctx: ToolExecContext,
    input: {
      columns?: TableColumnSchema[];
      rows?: Record<string, unknown>[];
      datasetRef?: string;
      ref?: string;
    },
  ): Promise<
    { ok: true; payload: TableBlockPayload } | { ok: false; error: ReturnType<typeof toolError> }
  > {
    const userId = ctx.userId ?? DEFAULT_USER_ID;

    let resolvedDatasetRef = input.datasetRef;
    if (input.ref) {
      const outRef = this.sandboxOutputs?.resolveRef(ctx.sessionId, userId, input.ref) ?? null;
      if (!outRef) {
        return {
          ok: false,
          error: toolError(
            "NOT_FOUND",
            `Sandbox output ref '${input.ref}' not found in this session.`,
          ),
        };
      }
      if (outRef.kind !== "table" || !outRef.datasetName) {
        return {
          ok: false,
          error: toolError("INVALID_ARGUMENT", `Sandbox ref '${input.ref}' is not a table output.`),
        };
      }
      resolvedDatasetRef = outRef.datasetName;
    }

    if (resolvedDatasetRef) {
      if (!this.parquetCache) {
        return {
          ok: false,
          error: toolError("UNAVAILABLE", "Dataset cache is not configured."),
        };
      }
      const slot = await this.parquetCache.readSlot(userId, resolvedDatasetRef, MAX_TABLE_ROWS);
      const { rows, capped } = capRowsToByteBudget(slot.rows, MAX_TABLE_ROWS, MAX_TABLE_BYTES);
      const columns: TableColumnSchema[] =
        input.columns && input.columns.length > 0
          ? input.columns
          : slot.meta.columns.map((c) => ({
              name: c.name,
              type: c.type,
              ...(c.type === "BIGINT"
                ? { format: "integer" as const }
                : c.type === "DOUBLE"
                  ? { format: "number" as const }
                  : c.type === "BOOLEAN"
                    ? { format: "boolean" as const }
                    : {}),
            }));
      return {
        ok: true,
        payload: {
          columns,
          rows,
          totalRows: slot.meta.totalRows,
          truncated: slot.truncated || capped,
          datasetRef: resolvedDatasetRef,
        },
      };
    }

    if (Array.isArray(input.rows)) {
      const { rows, capped } = capRowsToByteBudget(input.rows, MAX_TABLE_ROWS, MAX_TABLE_BYTES);
      const columns =
        input.columns && input.columns.length > 0 ? input.columns : inferColumnsFromRows(rows);
      return {
        ok: true,
        payload: {
          columns,
          rows,
          totalRows: input.rows.length,
          truncated: capped,
        },
      };
    }

    return {
      ok: false,
      error: toolError(
        "INVALID_ARGUMENT",
        "Provide one of `rows`, `datasetRef`, or sandbox `ref`.",
      ),
    };
  }

  private resolveImagePayload(
    ctx: ToolExecContext,
    input: { ref?: string; path?: string; alt?: string; caption?: string },
  ): { ok: true; payload: ImageBlockPayload } | { ok: false; error: ReturnType<typeof toolError> } {
    const userId = ctx.userId ?? DEFAULT_USER_ID;

    if (input.ref) {
      const outRef = this.sandboxOutputs?.resolveRef(ctx.sessionId, userId, input.ref) ?? null;
      if (!outRef) {
        return {
          ok: false,
          error: toolError(
            "NOT_FOUND",
            `Sandbox output ref '${input.ref}' not found in this session.`,
          ),
        };
      }
      if (outRef.kind !== "image" || !outRef.blobPath) {
        return {
          ok: false,
          error: toolError(
            "INVALID_ARGUMENT",
            `Sandbox ref '${input.ref}' is not an image output.`,
          ),
        };
      }
      return {
        ok: true,
        payload: {
          blobPath: outRef.blobPath,
          mimeType: outRef.mimeType ?? "image/webp",
          ...(input.alt ? { alt: input.alt } : outRef.title ? { alt: outRef.title } : {}),
          ...(input.caption ? { caption: input.caption } : {}),
        },
      };
    }

    if (input.path) {
      if (/^(https?:|data:|file:)/i.test(input.path)) {
        return {
          ok: false,
          error: toolError(
            "POLICY_DENIED",
            "Remote URLs and data URIs are not allowed in render_image.",
          ),
        };
      }
      if (!this.spaceDir) {
        return {
          ok: false,
          error: toolError("UNAVAILABLE", "Workspace directory is not configured."),
        };
      }
      const absPath = isAbsolute(input.path)
        ? resolve(input.path)
        : resolve(ctx.workingDir ?? this.spaceDir, input.path);
      // SECURITY: Hard path jail — only workspace files under spaceDir (never dataDir).
      if (
        !isInsideDir(this.spaceDir, absPath) ||
        (this.dataDir && isInsideDir(this.dataDir, absPath))
      ) {
        return {
          ok: false,
          error: toolError("POLICY_DENIED", "Image path must be inside the workspace directory."),
        };
      }
      const ext = extname(absPath).toLowerCase();
      const mimeType = IMAGE_EXT_MIME[ext];
      if (!mimeType) {
        return {
          ok: false,
          error: toolError("INVALID_ARGUMENT", `Unsupported image extension '${ext || "(none)"}'.`),
        };
      }
      if (!existsSync(absPath)) {
        return {
          ok: false,
          error: toolError("NOT_FOUND", `Image file not found: '${input.path}'.`),
        };
      }
      const size = statSync(absPath).size;
      if (size === 0 || size > MAX_IMAGE_BYTES) {
        return {
          ok: false,
          error: toolError(
            "INVALID_ARGUMENT",
            `Image file must be between 1 B and ${MAX_IMAGE_BYTES} B.`,
          ),
        };
      }
      const bytes = new Uint8Array(readFileSync(absPath));
      const { blobRef } = this.blobs.maybeExternalize(bytes, mimeType);
      if (!blobRef) {
        return { ok: false, error: toolError("INTERNAL", "Failed to store image blob.") };
      }
      return {
        ok: true,
        payload: {
          blobPath: blobRef.path.replace(/\\/g, "/"),
          mimeType,
          ...(input.alt ? { alt: input.alt } : {}),
          ...(input.caption ? { caption: input.caption } : {}),
        },
      };
    }

    return {
      ok: false,
      error: toolError(
        "INVALID_ARGUMENT",
        "Provide either a sandbox output `ref` or workspace `path`.",
      ),
    };
  }

  private resolveChartPayload(
    ctx: ToolExecContext,
    input: {
      option?: Record<string, unknown>;
      figure?: { data: Record<string, unknown>[]; layout?: Record<string, unknown> };
      ref?: string;
    },
  ): { ok: true; payload: ChartBlockPayload } | { ok: false; error: ReturnType<typeof toolError> } {
    const userId = ctx.userId ?? DEFAULT_USER_ID;

    if (input.ref) {
      const outRef = this.sandboxOutputs?.resolveRef(ctx.sessionId, userId, input.ref) ?? null;
      if (!outRef) {
        return {
          ok: false,
          error: toolError(
            "NOT_FOUND",
            `Sandbox output ref '${input.ref}' not found in this session.`,
          ),
        };
      }
      if ((outRef.kind !== "plotly" && outRef.kind !== "echarts") || !outRef.blobPath) {
        return {
          ok: false,
          error: toolError("INVALID_ARGUMENT", `Sandbox ref '${input.ref}' is not a chart output.`),
        };
      }
      const rawText = this.blobs.readText({
        blobId: "",
        path: outRef.blobPath,
        sha256: "",
        sizeBytes: 0,
        preview: "",
        contentType: "application/json",
      });
      if (Buffer.byteLength(rawText, "utf8") > MAX_CHART_BYTES) {
        return {
          ok: false,
          error: toolError(
            "INVALID_ARGUMENT",
            `Chart payload exceeds ${MAX_CHART_BYTES} byte limit.`,
          ),
        };
      }
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      if (outRef.kind === "plotly") {
        const fig = PlotlyFigureSchema.safeParse(parsed);
        if (!fig.success) {
          return {
            ok: false,
            error: toolError("INVALID_ARGUMENT", `Invalid Plotly figure: ${fig.error.message}`),
          };
        }
        return { ok: true, payload: { engine: "plotly", figure: fig.data } };
      }
      const check = validateEChartsOption(parsed);
      if (!check.ok) return { ok: false, error: toolError("POLICY_DENIED", check.error) };
      return { ok: true, payload: { engine: "echarts", option: parsed } };
    }

    if (input.option) {
      if (Buffer.byteLength(JSON.stringify(input.option), "utf8") > MAX_CHART_BYTES) {
        return {
          ok: false,
          error: toolError(
            "INVALID_ARGUMENT",
            `ECharts option exceeds ${MAX_CHART_BYTES} byte limit.`,
          ),
        };
      }
      const check = validateEChartsOption(input.option);
      if (!check.ok) return { ok: false, error: toolError("POLICY_DENIED", check.error) };
      return { ok: true, payload: { engine: "echarts", option: input.option } };
    }

    if (input.figure) {
      if (Buffer.byteLength(JSON.stringify(input.figure), "utf8") > MAX_CHART_BYTES) {
        return {
          ok: false,
          error: toolError(
            "INVALID_ARGUMENT",
            `Plotly figure exceeds ${MAX_CHART_BYTES} byte limit.`,
          ),
        };
      }
      return { ok: true, payload: { engine: "plotly", figure: input.figure } };
    }

    return {
      ok: false,
      error: toolError(
        "INVALID_ARGUMENT",
        "Provide one of `option` (ECharts), `figure` (Plotly), or sandbox `ref`.",
      ),
    };
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    if (toolName === "render_markdown") {
      const parsed = RenderMarkdownSchema.safeParse(args);
      if (!parsed.success) return toolError("INVALID_ARGUMENT", parsed.error.message);
      const { title, markdown, itemId, mode } = parsed.data;
      if (Buffer.byteLength(markdown, "utf8") > MAX_MARKDOWN_BYTES) {
        return toolError("INVALID_ARGUMENT", `Markdown exceeds ${MAX_MARKDOWN_BYTES} byte limit.`);
      }
      return this.upsertItem(ctx, {
        itemId,
        title,
        mode,
        blocks: [{ blockId: createId("blk"), kind: "markdown", payload: { markdown } }],
      });
    }

    if (toolName === "render_code") {
      const parsed = RenderCodeSchema.safeParse(args);
      if (!parsed.success) return toolError("INVALID_ARGUMENT", parsed.error.message);
      const { title, language, code, filename, itemId, mode } = parsed.data;
      if (Buffer.byteLength(code, "utf8") > MAX_CODE_BYTES) {
        return toolError("INVALID_ARGUMENT", `Code exceeds ${MAX_CODE_BYTES} byte limit.`);
      }
      return this.upsertItem(ctx, {
        itemId,
        title,
        mode,
        blocks: [
          {
            blockId: createId("blk"),
            kind: "code",
            payload: { language, code, ...(filename ? { filename } : {}) },
          },
        ],
      });
    }

    if (toolName === "render_html") {
      const parsed = RenderHtmlSchema.safeParse(args);
      if (!parsed.success) return toolError("INVALID_ARGUMENT", parsed.error.message);
      const { title, html, itemId, mode } = parsed.data;
      if (Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) {
        return toolError("INVALID_ARGUMENT", `HTML exceeds ${MAX_HTML_BYTES} byte limit.`);
      }
      return this.upsertItem(ctx, {
        itemId,
        title,
        mode,
        blocks: [{ blockId: createId("blk"), kind: "html", payload: { html } }],
      });
    }

    if (toolName === "render_table") {
      const parsed = RenderTableSchema.safeParse(args);
      if (!parsed.success) return toolError("INVALID_ARGUMENT", parsed.error.message);
      const resolved = await this.resolveTablePayload(ctx, parsed.data);
      if (!resolved.ok) return resolved.error;
      return this.upsertItem(ctx, {
        itemId: parsed.data.itemId,
        title: parsed.data.title,
        mode: parsed.data.mode,
        blocks: [{ blockId: createId("blk"), kind: "table", payload: resolved.payload }],
      });
    }

    if (toolName === "render_image") {
      const parsed = RenderImageSchema.safeParse(args);
      if (!parsed.success) return toolError("INVALID_ARGUMENT", parsed.error.message);
      const resolved = this.resolveImagePayload(ctx, parsed.data);
      if (!resolved.ok) return resolved.error;
      return this.upsertItem(ctx, {
        itemId: parsed.data.itemId,
        title: parsed.data.title,
        mode: parsed.data.mode,
        blocks: [{ blockId: createId("blk"), kind: "image", payload: resolved.payload }],
      });
    }

    if (toolName === "render_chart") {
      const parsed = RenderChartSchema.safeParse(args);
      if (!parsed.success) return toolError("INVALID_ARGUMENT", parsed.error.message);
      const resolved = this.resolveChartPayload(ctx, parsed.data);
      if (!resolved.ok) return resolved.error;
      return this.upsertItem(ctx, {
        itemId: parsed.data.itemId,
        title: parsed.data.title,
        mode: parsed.data.mode,
        blocks: [{ blockId: createId("blk"), kind: "chart", payload: resolved.payload }],
      });
    }

    if (toolName === "render_slides") {
      const parsed = RenderSlidesSchema.safeParse(args);
      if (!parsed.success) return toolError("INVALID_ARGUMENT", parsed.error.message);
      const doc: SlidesDeckDoc = {
        title: parsed.data.title,
        ...(parsed.data.subtitle ? { subtitle: parsed.data.subtitle } : {}),
        slides: parsed.data.slides,
      };
      return this.upsertItem(ctx, {
        itemId: parsed.data.itemId,
        title: parsed.data.title,
        blocks: [
          {
            blockId: createId("blk"),
            kind: "slides",
            payload: { doc } satisfies SlidesBlockPayload,
          },
        ],
      });
    }

    if (toolName === "edit_slides") {
      const parsed = EditSlidesSchema.safeParse(args);
      if (!parsed.success) return toolError("INVALID_ARGUMENT", parsed.error.message);
      return this.editSlidesItem(ctx, parsed.data);
    }

    if (toolName === "render_ui") {
      const parsed = RenderUiSchema.safeParse(args);
      if (!parsed.success) return toolError("INVALID_ARGUMENT", parsed.error.message);
      const checked = validateA2uiMessages(parsed.data.messages, A2UI_CANVAS_DISPLAY_SET, {
        fallbackSurfaceId: parsed.data.itemId,
      });
      if (!checked.ok) {
        return toolError("INVALID_ARGUMENT", checked.errors.join("\n"));
      }
      const itemId = parsed.data.itemId ?? checked.surfaceId;
      const existing = this.store.history.getSessionCanvasItem(ctx.sessionId, itemId);
      const priorA2ui = existing?.blocks.find((b) => b.kind === "a2ui")?.payload as
        | Partial<A2uiBlockPayload>
        | undefined;
      const mergedMessages = mergeA2uiMessages(
        Array.isArray(priorA2ui?.messages) ? priorA2ui.messages : [],
        checked.messages,
      );
      const payload: A2uiBlockPayload = {
        specVersion: A2UI_SPEC_VERSION,
        surfaceId: checked.surfaceId,
        catalogId: NANGO_A2UI_CATALOG_ID,
        messages: mergedMessages,
      };
      return this.persistUpsert(ctx, {
        itemId,
        title: parsed.data.title,
        revision: existing ? existing.revision + 1 : 1,
        blocks: [{ blockId: checked.surfaceId, kind: "a2ui", payload }],
      });
    }

    if (toolName === "render_report") {
      const parsed = RenderReportSchema.safeParse(args);
      if (!parsed.success) return toolError("INVALID_ARGUMENT", parsed.error.message);
      const { title, blocks: rawBlocks, itemId, mode } = parsed.data;
      const blocks: CanvasBlock[] = [];
      for (const b of rawBlocks) {
        const blockId = b.blockId ?? createId("blk");
        if (b.kind === "markdown") {
          if (Buffer.byteLength(b.markdown, "utf8") > MAX_MARKDOWN_BYTES) {
            return toolError(
              "INVALID_ARGUMENT",
              `Markdown block exceeds ${MAX_MARKDOWN_BYTES} bytes.`,
            );
          }
          blocks.push({ blockId, kind: "markdown", payload: { markdown: b.markdown } });
        } else if (b.kind === "code") {
          if (Buffer.byteLength(b.code, "utf8") > MAX_CODE_BYTES) {
            return toolError("INVALID_ARGUMENT", `Code block exceeds ${MAX_CODE_BYTES} bytes.`);
          }
          blocks.push({
            blockId,
            kind: "code",
            payload: {
              language: b.language,
              code: b.code,
              ...(b.filename ? { filename: b.filename } : {}),
            },
          });
        } else if (b.kind === "html") {
          if (Buffer.byteLength(b.html, "utf8") > MAX_HTML_BYTES) {
            return toolError("INVALID_ARGUMENT", `HTML block exceeds ${MAX_HTML_BYTES} bytes.`);
          }
          blocks.push({ blockId, kind: "html", payload: { html: b.html } });
        } else if (b.kind === "card_list") {
          blocks.push({ blockId, kind: "card_list", payload: { cards: b.cards } });
        } else if (b.kind === "table") {
          const resolved = await this.resolveTablePayload(ctx, b);
          if (!resolved.ok) return resolved.error;
          blocks.push({ blockId, kind: "table", payload: resolved.payload });
        } else if (b.kind === "image") {
          const resolved = this.resolveImagePayload(ctx, b);
          if (!resolved.ok) return resolved.error;
          blocks.push({ blockId, kind: "image", payload: resolved.payload });
        } else if (b.kind === "chart") {
          const resolved = this.resolveChartPayload(ctx, b);
          if (!resolved.ok) return resolved.error;
          blocks.push({ blockId, kind: "chart", payload: resolved.payload });
        }
      }
      return this.upsertItem(ctx, { itemId, title, mode, blocks });
    }

    if (toolName === "edit_html") {
      const parsed = EditHtmlSchema.safeParse(args);
      if (!parsed.success) return toolError("INVALID_ARGUMENT", parsed.error.message);
      return this.editHtmlItem(ctx, parsed.data);
    }

    return toolError("NOT_FOUND", `Unknown canvas tool '${toolName}'`);
  }

  emitMcpAppItem(ev: {
    serverId: string;
    toolName: string;
    rawToolName: string;
    resourceUri: string;
    html: string;
    csp?: McpAppCspMeta;
    toolInput: unknown;
    toolResult: unknown;
    ctx: ToolExecContext;
  }): void {
    const payload: McpAppBlockPayload = {
      serverId: ev.serverId,
      toolName: ev.toolName,
      rawToolName: ev.rawToolName,
      resourceUri: ev.resourceUri,
      html: ev.html,
      ...(ev.csp ? { csp: ev.csp } : {}),
      toolInput: ev.toolInput,
      toolResult: ev.toolResult,
    };
    this.persistUpsert(ev.ctx, {
      itemId: createId("cnv"),
      title: `${ev.serverId}: ${ev.rawToolName}`,
      revision: 1,
      blocks: [{ blockId: createId("blk"), kind: "mcp-app", payload }],
    });
  }

  private editSlidesItem(
    ctx: ToolExecContext,
    input: z.infer<typeof EditSlidesSchema>,
  ): ReturnType<typeof toolOk> | ReturnType<typeof toolError> {
    const existing = this.store.history.getSessionCanvasItem(ctx.sessionId, input.itemId);
    if (!existing) {
      return toolError("NOT_FOUND", `Canvas item '${input.itemId}' not found in this session.`);
    }
    const targetIdx = existing.blocks.findIndex(
      (b) => b.kind === "slides" && (!input.blockId || b.blockId === input.blockId),
    );
    if (targetIdx === -1) {
      return toolError(
        "NOT_FOUND",
        `Canvas item '${input.itemId}' does not contain a slides block.`,
      );
    }
    const currentDoc = (existing.blocks[targetIdx]!.payload as SlidesBlockPayload | undefined)?.doc;
    if (!currentDoc) {
      return toolError("INVALID_ARGUMENT", "Existing slides block has no deck document.");
    }
    const res = applySlideEdit(currentDoc, {
      action: input.action,
      targetSlideIds: input.targetSlideIds,
      slides: input.slides,
    });
    if (!res.changed) {
      return toolError(
        "INVALID_ARGUMENT",
        `Slide edit '${input.action}' made no changes (check targetSlideIds and keep at least 1 slide).`,
      );
    }
    const nextBlocks = existing.blocks.map((b, idx) =>
      idx === targetIdx ? { ...b, payload: { doc: res.doc } satisfies SlidesBlockPayload } : b,
    );
    return this.persistUpsert(ctx, {
      itemId: existing.id,
      title: input.title ?? existing.title,
      revision: existing.revision + 1,
      blocks: nextBlocks,
    });
  }

  private editHtmlItem(
    ctx: ToolExecContext,
    input: z.infer<typeof EditHtmlSchema>,
  ): ReturnType<typeof toolOk> | ReturnType<typeof toolError> {
    const existing = this.store.history.getSessionCanvasItem(ctx.sessionId, input.itemId);
    if (!existing) {
      return toolError("NOT_FOUND", `Canvas item '${input.itemId}' not found in this session.`);
    }

    const htmlIndices: number[] = [];
    for (let i = 0; i < existing.blocks.length; i++) {
      const b = existing.blocks[i]!;
      if (b.kind !== "html") continue;
      if (!input.blockId || b.blockId === input.blockId) {
        htmlIndices.push(i);
      }
    }
    if (htmlIndices.length === 0) {
      return toolError(
        "NOT_FOUND",
        input.blockId
          ? `HTML block '${input.blockId}' not found in item '${input.itemId}'.`
          : `Canvas item '${input.itemId}' does not contain an HTML block.`,
      );
    }
    if (htmlIndices.length > 1) {
      return toolError(
        "INVALID_ARGUMENT",
        `Canvas item '${input.itemId}' has multiple HTML blocks; specify blockId.`,
      );
    }

    const targetIdx = htmlIndices[0]!;
    const targetBlock = existing.blocks[targetIdx]!;
    const currentHtml = String((targetBlock.payload as { html?: unknown } | undefined)?.html ?? "");
    const applied = applyHtmlEdits(currentHtml, input.edits);
    if (!applied.ok) {
      return toolError("INVALID_ARGUMENT", applied.error);
    }
    if (Buffer.byteLength(applied.html, "utf8") > MAX_HTML_BYTES) {
      return toolError("INVALID_ARGUMENT", `Edited HTML exceeds ${MAX_HTML_BYTES} byte limit.`);
    }

    const nextBlocks = existing.blocks.map((b, idx) =>
      idx === targetIdx ? { ...b, payload: { html: applied.html } } : b,
    );
    return this.persistUpsert(ctx, {
      itemId: existing.id,
      title: input.title ?? existing.title,
      revision: existing.revision + 1,
      blocks: nextBlocks,
    });
  }

  private upsertItem(
    ctx: ToolExecContext,
    input: {
      itemId?: string;
      title: string;
      mode?: "replace" | "append";
      blocks: CanvasBlock[];
    },
  ): ReturnType<typeof toolOk> | ReturnType<typeof toolError> {
    const existing: CanvasItem | null = input.itemId
      ? this.store.history.getSessionCanvasItem(ctx.sessionId, input.itemId)
      : null;

    const mode = input.mode ?? "replace";
    let finalBlocks = input.blocks;
    if (existing && mode === "append") {
      if (existing.blocks.some((b) => EXCLUSIVE_CANVAS_BLOCK_KINDS.has(b.kind))) {
        return toolError(
          "INVALID_ARGUMENT",
          `Cannot append blocks to exclusive Canvas item '${existing.id}'.`,
        );
      }
      finalBlocks = [...existing.blocks, ...input.blocks];
    }

    const itemId = input.itemId ?? createId("cnv");
    const revision = existing ? existing.revision + 1 : 1;
    return this.persistUpsert(ctx, {
      itemId,
      title: input.title,
      revision,
      blocks: finalBlocks,
    });
  }

  private persistUpsert(
    ctx: ToolExecContext,
    input: {
      itemId: string;
      title: string;
      revision: number;
      blocks: CanvasBlock[];
    },
  ) {
    const blockKinds: CanvasBlockKind[] = input.blocks.map((b) => b.kind);
    const summary = summarizeBlocks(input.blocks);
    const provenance = {
      sessionId: ctx.sessionId,
      taskId: ctx.taskId,
      runId: ctx.runId,
    };

    const assetBlobPaths: string[] = [];
    for (const b of input.blocks) {
      if (b.kind === "image") {
        const bp = (b.payload as Partial<ImageBlockPayload> | undefined)?.blobPath;
        if (typeof bp === "string" && bp.length > 0) assetBlobPaths.push(bp);
      }
    }

    // CONTRACT: Externalize blocks > 8 KB through kernel BlobStore so run_event stays compact and lossless.
    const ext = this.blobs.maybeExternalize(input.blocks, "application/json");
    const payload: CanvasUpsertPayload = {
      itemId: input.itemId,
      title: input.title,
      revision: input.revision,
      blockKinds,
      ...(ext.blobRef ? { blobRef: ext.blobRef } : { blocks: input.blocks }),
      ...(assetBlobPaths.length > 0 ? { assetBlobPaths } : {}),
      summary,
      provenance,
    };

    const stepNo = this.store.getRun(ctx.runId)?.stepCursor ?? 0;
    const ev = this.store.appendRunEvent(ctx.runId, stepNo, "canvas.upsert", payload);

    this.emitEvent({
      type: "canvas.upsert",
      runId: ctx.runId,
      taskId: ctx.taskId,
      sessionId: ctx.sessionId,
      userId: ctx.userId,
      stepNo: ev.stepNo,
      seq: ev.seq,
      timestamp: ev.createdAt,
      payload,
    });

    return toolOk({
      itemId: input.itemId,
      title: input.title,
      revision: input.revision,
      blockCount: input.blocks.length,
      blockKinds,
      summary,
    });
  }
}
