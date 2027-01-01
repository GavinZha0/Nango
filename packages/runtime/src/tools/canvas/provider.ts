// Canvas deliverable ToolProvider: render_*, edit_html, edit_slides, render_a2ui, and MCP App emission.
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import type { ParquetSlotCache } from "@nango/domain-datasource";
import type { BlobStore, KernelStore } from "@nango/kernel";
import {
  A2UI_CANVAS_DISPLAY_COMPONENTS,
  A2UI_CANVAS_DISPLAY_SET,
  A2UI_SPEC_VERSION,
  DEFAULT_USER_ID,
  EXCLUSIVE_CANVAS_BLOCK_KINDS,
  IMAGE_MIME_BY_EXT,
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
import type { SandboxOutputRegistry } from "../sandbox-outputs.js";
import {
  applyHtmlEdits,
  capRowsToByteBudget,
  inferColumnsFromRows,
  isInsideDir,
  summarizeBlocks,
  validateEChartsOption,
} from "./helpers.js";
import {
  EditHtmlSchema,
  EditSlidesSchema,
  MAX_CHART_BYTES,
  MAX_CODE_BYTES,
  MAX_HTML_BYTES,
  MAX_IMAGE_BYTES,
  MAX_MARKDOWN_BYTES,
  MAX_TABLE_BYTES,
  MAX_TABLE_ROWS,
  PlotlyFigureSchema,
  RenderChartSchema,
  RenderCodeSchema,
  RenderHtmlSchema,
  RenderImageSchema,
  RenderMarkdownSchema,
  RenderReportSchema,
  RenderSlidesSchema,
  RenderTableSchema,
  RenderUiSchema,
} from "./schemas.js";

export interface CanvasToolProviderOptions {
  store: KernelStore;
  blobs: BlobStore;
  emitEvent: (event: CanonicalEvent) => void;
  parquetCache?: ParquetSlotCache;
  sandboxOutputs?: SandboxOutputRegistry;
  spaceDir?: string;
  dataDir?: string;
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
          "Display a standalone Markdown document in Canvas. Pass itemId to update in place (or mode='append').",
        inputSchema: z.toJSONSchema(RenderMarkdownSchema) as Record<string, unknown>,
      },
      {
        name: "render_code",
        description: "Display a code deliverable (max 256 KB) in Canvas. Pass itemId to replace.",
        inputSchema: z.toJSONSchema(RenderCodeSchema) as Record<string, unknown>,
      },
      {
        name: "render_table",
        description:
          "Display a table in Canvas from inline rows, a datasetRef, or a sandbox ref (displays up to 300 rows / 1 MB).",
        inputSchema: z.toJSONSchema(RenderTableSchema) as Record<string, unknown>,
      },
      {
        name: "render_image",
        description:
          "Display an image in Canvas from a sandbox output ref or workspace file path (no remote URLs).",
        inputSchema: z.toJSONSchema(RenderImageSchema) as Record<string, unknown>,
      },
      {
        name: "render_chart",
        description:
          "Display an interactive chart in Canvas using an ECharts JSON option, Plotly figure, or sandbox emit_chart ref.",
        inputSchema: z.toJSONSchema(RenderChartSchema) as Record<string, unknown>,
      },
      {
        name: "render_report",
        description:
          "Display a composite multi-block report (markdown, chart, table, image, code, card_list) in one Canvas card.",
        inputSchema: z.toJSONSchema(RenderReportSchema) as Record<string, unknown>,
      },
    ];

    if (caps.html) {
      tools.push(
        {
          name: "render_html",
          description:
            "Display a standalone sandboxed HTML document (max 1 MB) in Canvas. Use edit_html for incremental edits.",
          inputSchema: z.toJSONSchema(RenderHtmlSchema) as Record<string, unknown>,
        },
        {
          name: "edit_html",
          description:
            "Patch an existing Canvas HTML block incrementally with exact single-match { find, replace } edits.",
          inputSchema: z.toJSONSchema(EditHtmlSchema) as Record<string, unknown>,
        },
      );
    }

    if (caps.slides) {
      tools.push(
        {
          name: "render_slides",
          description:
            "Display an interactive slide deck in Canvas. Use edit_slides for incremental edits.",
          inputSchema: z.toJSONSchema(RenderSlidesSchema) as Record<string, unknown>,
        },
        {
          name: "edit_slides",
          description:
            "Incrementally insert, replace, or delete slides in an existing Canvas slide deck.",
          inputSchema: z.toJSONSchema(EditSlidesSchema) as Record<string, unknown>,
        },
      );
    }

    if (caps.a2ui) {
      tools.push({
        name: "render_a2ui",
        description:
          "Display or incrementally update an A2UI v1.0 surface in Canvas (createSurface, updateComponents, updateDataModel, deleteSurface).",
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
          "Keep prose, explanations, short inline code, and small Markdown tables (<= 10 rows and <= 6 columns) in chat.",
          "Raw tool outputs stay in chat tool cards; use Canvas tools for tangible deliverables:",
          "- `render_chart`: ECharts business/topology charts (`option`) or Plotly scientific charts (`figure` or sandbox `ref`).",
          "- `render_table`: larger tabular answers (> 10 rows or > 6 cols) from `datasetRef`, sandbox `ref`, or inline rows.",
          "- `render_image`: plots/images from a sandbox `ref` or workspace file path (never remote URLs).",
          `- \`render_code\`, \`render_markdown\`${mountedTools.has("render_html") ? ", `render_html` (+ `edit_html`)" : ""}${mountedTools.has("render_slides") ? ", `render_slides` (+ `edit_slides`)" : ""}, \`render_report\`.`,
          'Pass `itemId` to update an existing card in place (or `mode: "append"` to append blocks).',
        ].join("\n"),
      },
    ];

    if (mountedTools.has("render_a2ui")) {
      blocks.push({
        id: "a2ui-catalog",
        slot: "outcomes",
        placement: "system",
        title: "A2UI v1.0 Surface Catalog",
        text: [
          `Use \`render_a2ui\` with A2UI ${A2UI_SPEC_VERSION} messages (\`createSurface\`, \`updateComponents\`, \`updateDataModel\`, \`deleteSurface\`) and \`{"@path": "/..."}\` bindings.`,
          `Allowed Canvas components (${A2UI_CANVAS_DISPLAY_COMPONENTS.length}): ${A2UI_CANVAS_DISPLAY_COMPONENTS.join(", ")}.`,
          "Component props are flat (no `props` wrapper); layout containers (`Row`/`Column`/`Card`) reference child IDs via `children` / `child`, with root id `root`.",
          "Custom components: `Chart` (`option`), `PlotlyChart` (`figure`), `DataTable` (`columns`, `rows`, `totalRows?`), `KpiCard` (`label`, `value`, `delta?`, `trend?`).",
          'Native `Image`: `{ url }` only (no `ref`/`alt` keys) — pass a sandbox `outputs[].ref` (e.g. `"out_..."`) directly as `url` for full-res plots; avoid base64 data URIs.',
          'Minimal example: `messages: [{"version":"1.0","createSurface":{"surfaceId":"s1","catalogId":"nango/workspace@1"}},{"version":"1.0","updateComponents":{"surfaceId":"s1","components":[{"id":"root","component":"Column","children":["k1"]},{"id":"k1","component":"KpiCard","label":"CPU","value":"45%"}]}}]`',
          "For interactive user input forms, use `ask(kind='form', a2ui={ messages })` in chat rather than `render_a2ui`.",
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
        return { ok: false, error: toolError("UNAVAILABLE", "Dataset cache is not configured.") };
      }
      const slot = await this.parquetCache.readSlot(userId, resolvedDatasetRef, MAX_TABLE_ROWS);
      const { rows, capped } = capRowsToByteBudget(slot.rows, MAX_TABLE_ROWS, MAX_TABLE_BYTES);
      const columns: TableColumnSchema[] = input.columns?.length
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
      return {
        ok: true,
        payload: {
          columns: input.columns?.length ? input.columns : inferColumnsFromRows(rows),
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
      const mimeType = IMAGE_MIME_BY_EXT[ext];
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
      const { blobRef } = this.blobs.maybeExternalize(
        new Uint8Array(readFileSync(absPath)),
        mimeType,
      );
      if (!blobRef)
        return { ok: false, error: toolError("INTERNAL", "Failed to store image blob.") };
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
          error: toolError("INVALID_ARGUMENT", `Chart exceeds ${MAX_CHART_BYTES} B.`),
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
          error: toolError("INVALID_ARGUMENT", `ECharts option exceeds ${MAX_CHART_BYTES} B.`),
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
          error: toolError("INVALID_ARGUMENT", `Plotly figure exceeds ${MAX_CHART_BYTES} B.`),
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
      const p = RenderMarkdownSchema.safeParse(args);
      if (!p.success) return toolError("INVALID_ARGUMENT", p.error.message);
      if (Buffer.byteLength(p.data.markdown, "utf8") > MAX_MARKDOWN_BYTES) {
        return toolError("INVALID_ARGUMENT", `Markdown exceeds ${MAX_MARKDOWN_BYTES} byte limit.`);
      }
      return this.upsertItem(ctx, {
        itemId: p.data.itemId,
        title: p.data.title,
        mode: p.data.mode,
        blocks: [
          { blockId: createId("blk"), kind: "markdown", payload: { markdown: p.data.markdown } },
        ],
      });
    }

    if (toolName === "render_code") {
      const p = RenderCodeSchema.safeParse(args);
      if (!p.success) return toolError("INVALID_ARGUMENT", p.error.message);
      if (Buffer.byteLength(p.data.code, "utf8") > MAX_CODE_BYTES) {
        return toolError("INVALID_ARGUMENT", `Code exceeds ${MAX_CODE_BYTES} byte limit.`);
      }
      return this.upsertItem(ctx, {
        itemId: p.data.itemId,
        title: p.data.title,
        mode: p.data.mode,
        blocks: [
          {
            blockId: createId("blk"),
            kind: "code",
            payload: {
              language: p.data.language,
              code: p.data.code,
              ...(p.data.filename ? { filename: p.data.filename } : {}),
            },
          },
        ],
      });
    }

    if (toolName === "render_html") {
      const p = RenderHtmlSchema.safeParse(args);
      if (!p.success) return toolError("INVALID_ARGUMENT", p.error.message);
      if (Buffer.byteLength(p.data.html, "utf8") > MAX_HTML_BYTES) {
        return toolError("INVALID_ARGUMENT", `HTML exceeds ${MAX_HTML_BYTES} byte limit.`);
      }
      return this.upsertItem(ctx, {
        itemId: p.data.itemId,
        title: p.data.title,
        mode: p.data.mode,
        blocks: [{ blockId: createId("blk"), kind: "html", payload: { html: p.data.html } }],
      });
    }

    if (toolName === "render_table") {
      const p = RenderTableSchema.safeParse(args);
      if (!p.success) return toolError("INVALID_ARGUMENT", p.error.message);
      const resolved = await this.resolveTablePayload(ctx, p.data);
      if (!resolved.ok) return resolved.error;
      return this.upsertItem(ctx, {
        itemId: p.data.itemId,
        title: p.data.title,
        mode: p.data.mode,
        blocks: [{ blockId: createId("blk"), kind: "table", payload: resolved.payload }],
      });
    }

    if (toolName === "render_image") {
      const p = RenderImageSchema.safeParse(args);
      if (!p.success) return toolError("INVALID_ARGUMENT", p.error.message);
      const resolved = this.resolveImagePayload(ctx, p.data);
      if (!resolved.ok) return resolved.error;
      return this.upsertItem(ctx, {
        itemId: p.data.itemId,
        title: p.data.title,
        mode: p.data.mode,
        blocks: [{ blockId: createId("blk"), kind: "image", payload: resolved.payload }],
      });
    }

    if (toolName === "render_chart") {
      const p = RenderChartSchema.safeParse(args);
      if (!p.success) return toolError("INVALID_ARGUMENT", p.error.message);
      const resolved = this.resolveChartPayload(ctx, p.data);
      if (!resolved.ok) return resolved.error;
      return this.upsertItem(ctx, {
        itemId: p.data.itemId,
        title: p.data.title,
        mode: p.data.mode,
        blocks: [{ blockId: createId("blk"), kind: "chart", payload: resolved.payload }],
      });
    }

    if (toolName === "render_slides") {
      const p = RenderSlidesSchema.safeParse(args);
      if (!p.success) return toolError("INVALID_ARGUMENT", p.error.message);
      const doc: SlidesDeckDoc = {
        title: p.data.title,
        ...(p.data.subtitle ? { subtitle: p.data.subtitle } : {}),
        slides: p.data.slides,
      };
      return this.upsertItem(ctx, {
        itemId: p.data.itemId,
        title: p.data.title,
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
      const p = EditSlidesSchema.safeParse(args);
      if (!p.success) return toolError("INVALID_ARGUMENT", p.error.message);
      return this.editSlidesItem(ctx, p.data);
    }

    if (toolName === "render_a2ui") {
      const p = RenderUiSchema.safeParse(args);
      if (!p.success) return toolError("INVALID_ARGUMENT", p.error.message);
      const checked = validateA2uiMessages(p.data.messages, A2UI_CANVAS_DISPLAY_SET, {
        fallbackSurfaceId: p.data.itemId,
      });
      if (!checked.ok) return toolError("INVALID_ARGUMENT", checked.errors.join("\n"));
      const resolved = this.resolveA2uiImageRefs(ctx, checked.messages);
      if (!resolved.ok) return resolved.error;
      const itemId = p.data.itemId ?? checked.surfaceId;
      const existing = this.store.history.getSessionCanvasItem(ctx.sessionId, itemId);
      const priorA2ui = existing?.blocks.find((b) => b.kind === "a2ui")?.payload as
        | Partial<A2uiBlockPayload>
        | undefined;
      const payload: A2uiBlockPayload = {
        specVersion: A2UI_SPEC_VERSION,
        surfaceId: checked.surfaceId,
        catalogId: NANGO_A2UI_CATALOG_ID,
        messages: mergeA2uiMessages(
          Array.isArray(priorA2ui?.messages) ? priorA2ui.messages : [],
          resolved.messages,
        ),
      };
      return this.persistUpsert(ctx, {
        itemId,
        title: p.data.title,
        revision: existing ? existing.revision + 1 : 1,
        blocks: [{ blockId: checked.surfaceId, kind: "a2ui", payload }],
      });
    }

    if (toolName === "render_report") {
      const p = RenderReportSchema.safeParse(args);
      if (!p.success) return toolError("INVALID_ARGUMENT", p.error.message);
      const blocks: CanvasBlock[] = [];
      for (const b of p.data.blocks) {
        const blockId = b.blockId ?? createId("blk");
        if (b.kind === "markdown") {
          if (Buffer.byteLength(b.markdown, "utf8") > MAX_MARKDOWN_BYTES) {
            return toolError("INVALID_ARGUMENT", `Markdown block exceeds ${MAX_MARKDOWN_BYTES} B.`);
          }
          blocks.push({ blockId, kind: "markdown", payload: { markdown: b.markdown } });
        } else if (b.kind === "code") {
          if (Buffer.byteLength(b.code, "utf8") > MAX_CODE_BYTES) {
            return toolError("INVALID_ARGUMENT", `Code block exceeds ${MAX_CODE_BYTES} B.`);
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
      return this.upsertItem(ctx, {
        itemId: p.data.itemId,
        title: p.data.title,
        mode: p.data.mode,
        blocks,
      });
    }

    if (toolName === "edit_html") {
      const p = EditHtmlSchema.safeParse(args);
      if (!p.success) return toolError("INVALID_ARGUMENT", p.error.message);
      return this.editHtmlItem(ctx, p.data);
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

  private editSlidesItem(ctx: ToolExecContext, input: z.infer<typeof EditSlidesSchema>) {
    const existing = this.store.history.getSessionCanvasItem(ctx.sessionId, input.itemId);
    if (!existing) return toolError("NOT_FOUND", `Canvas item '${input.itemId}' not found.`);
    const targetIdx = existing.blocks.findIndex(
      (b) => b.kind === "slides" && (!input.blockId || b.blockId === input.blockId),
    );
    if (targetIdx === -1) {
      return toolError("NOT_FOUND", `Canvas item '${input.itemId}' has no matching slides block.`);
    }
    const currentDoc = (existing.blocks[targetIdx]!.payload as SlidesBlockPayload | undefined)?.doc;
    if (!currentDoc) return toolError("INVALID_ARGUMENT", "Slides block has no deck document.");
    const res = applySlideEdit(currentDoc, {
      action: input.action,
      targetSlideIds: input.targetSlideIds,
      slides: input.slides,
    });
    if (!res.changed) {
      return toolError("INVALID_ARGUMENT", `Slide edit '${input.action}' made no changes.`);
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

  private editHtmlItem(ctx: ToolExecContext, input: z.infer<typeof EditHtmlSchema>) {
    const existing = this.store.history.getSessionCanvasItem(ctx.sessionId, input.itemId);
    if (!existing) return toolError("NOT_FOUND", `Canvas item '${input.itemId}' not found.`);
    const htmlIndices = existing.blocks
      .map((b, idx) =>
        b.kind === "html" && (!input.blockId || b.blockId === input.blockId) ? idx : -1,
      )
      .filter((idx) => idx !== -1);
    if (htmlIndices.length === 0) {
      return toolError("NOT_FOUND", `Canvas item '${input.itemId}' has no matching HTML block.`);
    }
    if (htmlIndices.length > 1) {
      return toolError("INVALID_ARGUMENT", "Multiple HTML blocks found; specify blockId.");
    }
    const targetIdx = htmlIndices[0]!;
    const currentHtml = String(
      (existing.blocks[targetIdx]!.payload as { html?: unknown } | undefined)?.html ?? "",
    );
    const applied = applyHtmlEdits(currentHtml, input.edits);
    if (!applied.ok) return toolError("INVALID_ARGUMENT", applied.error);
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

  private resolveA2uiImageRefs(
    ctx: ToolExecContext,
    messages: readonly A2uiBlockPayload["messages"][number][],
  ):
    | { ok: true; messages: A2uiBlockPayload["messages"] }
    | { ok: false; error: ReturnType<typeof toolError> } {
    const userId = ctx.userId ?? DEFAULT_USER_ID;
    const resolveComponents = (
      comps: Array<Record<string, unknown>>,
    ):
      | { ok: true; comps: Array<Record<string, unknown>> }
      | { ok: false; error: ReturnType<typeof toolError> } => {
      const next: Array<Record<string, unknown>> = [];
      for (const comp of comps) {
        if (comp.component !== "Image") {
          next.push(comp);
          continue;
        }
        const clone: Record<string, unknown> = { ...comp };
        const rawRef =
          typeof clone.ref === "string" && clone.ref.trim()
            ? clone.ref.trim()
            : typeof clone.url === "string" && clone.url.trim().startsWith("out_")
              ? clone.url.trim()
              : null;
        delete clone.ref;
        delete clone.alt;
        if (rawRef) {
          const outRef = this.sandboxOutputs?.resolveRef(ctx.sessionId, userId, rawRef) ?? null;
          if (!outRef) {
            return {
              ok: false,
              error: toolError(
                "NOT_FOUND",
                `Sandbox image ref '${rawRef}' not found in this session.`,
              ),
            };
          }
          if (outRef.kind !== "image" || !outRef.blobPath) {
            return {
              ok: false,
              error: toolError("INVALID_ARGUMENT", `Sandbox ref '${rawRef}' is not an image.`),
            };
          }
          clone.url = `/api/blobs/raw?path=${encodeURIComponent(outRef.blobPath)}&mime=${encodeURIComponent(outRef.mimeType ?? "image/webp")}`;
        }
        next.push(clone);
      }
      return { ok: true, comps: next };
    };

    const out: A2uiBlockPayload["messages"] = [];
    for (const msg of messages) {
      if ("updateComponents" in msg) {
        const res = resolveComponents(msg.updateComponents.components);
        if (!res.ok) return res;
        out.push({
          ...msg,
          updateComponents: {
            ...msg.updateComponents,
            components: res.comps as A2uiBlockPayload["messages"][number] extends {
              updateComponents: { components: infer C };
            }
              ? C
              : never,
          },
        });
      } else if ("createSurface" in msg && Array.isArray(msg.createSurface.components)) {
        const res = resolveComponents(msg.createSurface.components);
        if (!res.ok) return res;
        out.push({
          ...msg,
          createSurface: {
            ...msg.createSurface,
            components: res.comps as NonNullable<
              Extract<
                A2uiBlockPayload["messages"][number],
                { createSurface: unknown }
              >["createSurface"]["components"]
            >,
          },
        });
      } else {
        out.push(msg);
      }
    }
    return { ok: true, messages: out };
  }

  private upsertItem(
    ctx: ToolExecContext,
    input: { itemId?: string; title: string; mode?: "replace" | "append"; blocks: CanvasBlock[] },
  ) {
    const existing: CanvasItem | null = input.itemId
      ? this.store.history.getSessionCanvasItem(ctx.sessionId, input.itemId)
      : null;
    let finalBlocks = input.blocks;
    if (existing && (input.mode ?? "replace") === "append") {
      if (existing.blocks.some((b) => EXCLUSIVE_CANVAS_BLOCK_KINDS.has(b.kind))) {
        return toolError(
          "INVALID_ARGUMENT",
          `Cannot append blocks to exclusive card '${existing.id}'.`,
        );
      }
      finalBlocks = [...existing.blocks, ...input.blocks];
    }
    return this.persistUpsert(ctx, {
      itemId: input.itemId ?? createId("cnv"),
      title: input.title,
      revision: existing ? existing.revision + 1 : 1,
      blocks: finalBlocks,
    });
  }

  private persistUpsert(
    ctx: ToolExecContext,
    input: { itemId: string; title: string; revision: number; blocks: CanvasBlock[] },
  ) {
    const blockKinds: CanvasBlockKind[] = input.blocks.map((b) => b.kind);
    const summary = summarizeBlocks(input.blocks);
    const provenance = {
      sessionId: ctx.sessionId,
      taskId: ctx.taskId,
      runId: ctx.runId,
      ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
    };
    const assetBlobPaths = input.blocks
      .filter((b) => b.kind === "image")
      .map((b) => (b.payload as Partial<ImageBlockPayload> | undefined)?.blobPath)
      .filter((p): p is string => typeof p === "string" && p.length > 0);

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
