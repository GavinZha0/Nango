// Canvas deliverable tools: render_markdown, render_code, render_html, edit_html, render_report.
import type { BlobStore, KernelStore } from "@nango/kernel";
import {
  EXCLUSIVE_CANVAS_BLOCK_KINDS,
  createId,
  toolError,
  toolOk,
  type CanonicalEvent,
  type CanvasBlock,
  type CanvasBlockKind,
  type CanvasItem,
  type CanvasUpsertPayload,
  type CapabilityGrant,
  type CardListItem,
  type PromptBlock,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";
import { z } from "zod";

const MAX_CODE_BYTES = 256 * 1024;
const MAX_HTML_BYTES = 1024 * 1024;
const MAX_MARKDOWN_BYTES = 512 * 1024;
const MAX_REPORT_BLOCKS = 20;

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
}

function summarizeBlocks(blocks: readonly CanvasBlock[]): string {
  if (blocks.length === 1) {
    const b = blocks[0]!;
    if (b.kind === "code") {
      const p = b.payload as { language?: string; filename?: string } | undefined;
      return p?.filename ? `${p.filename} · ${p.language ?? "code"}` : (p?.language ?? "code");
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

  constructor(opts: CanvasToolProviderOptions) {
    this.store = opts.store;
    this.blobs = opts.blobs;
    this.emitEvent = opts.emitEvent;
  }

  async listTools(_caps: CapabilityGrant): Promise<ToolDefinition[]> {
    return [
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
        name: "render_report",
        description:
          "Display a composite multi-block report (combining markdown, code, html, and card_list blocks) in a single Canvas card.",
        inputSchema: z.toJSONSchema(RenderReportSchema) as Record<string, unknown>,
      },
    ];
  }

  promptBlocks(_caps: CapabilityGrant, mountedTools: ReadonlySet<string>): PromptBlock[] {
    if (
      !mountedTools.has("render_code") &&
      !mountedTools.has("render_html") &&
      !mountedTools.has("render_markdown") &&
      !mountedTools.has("render_report")
    ) {
      return [];
    }
    return [
      {
        id: "canvas-placement",
        slot: "outcomes",
        placement: "system",
        title: "Canvas Deliverables",
        text: [
          "Keep prose, explanations, and short inline code blocks in chat.",
          "Use Canvas tools for tangible deliverables the user wants to inspect or keep:",
          "- `render_code`: standalone scripts, queries, or configs (writing to disk still uses file tools).",
          "- `render_html`: standalone interactive HTML pages; use `edit_html` for subsequent incremental edits instead of resending the full document.",
          "- `render_markdown`: standalone long-form documents.",
          "- `render_report`: composite deliverables combining multiple blocks (markdown, code, html, card_list) in one card.",
          'Pass `itemId` to update an existing Canvas card in place (or `mode: "append"` to append blocks) instead of creating duplicate cards.',
        ].join("\n"),
      },
    ];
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

    // CONTRACT: Externalize blocks > 8 KB through kernel BlobStore so run_event stays compact and lossless.
    const ext = this.blobs.maybeExternalize(input.blocks, "application/json");
    const payload: CanvasUpsertPayload = {
      itemId: input.itemId,
      title: input.title,
      revision: input.revision,
      blockKinds,
      ...(ext.blobRef ? { blobRef: ext.blobRef } : { blocks: input.blocks }),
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
