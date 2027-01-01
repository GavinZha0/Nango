import { z } from "zod";

export const MAX_CODE_BYTES = 256 * 1024;
export const MAX_HTML_BYTES = 1024 * 1024;
export const MAX_MARKDOWN_BYTES = 512 * 1024;
export const MAX_REPORT_BLOCKS = 20;
export const MAX_TABLE_ROWS = 300;
export const MAX_TABLE_BYTES = 1024 * 1024;
export const MAX_CHART_BYTES = 1024 * 1024;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export const CardListItemSchema = z.object({
  index: z.number().int().positive().optional(),
  sourceKind: z.enum(["web", "kb", "sql", "file"]).optional(),
  title: z.string().min(1),
  url: z.string().optional(),
  subtitle: z.string().optional(),
  snippet: z.string().optional(),
  meta: z.string().optional(),
  image: z.string().optional(),
});

export const TableColumnSchemaZ = z.object({
  name: z.string().min(1),
  label: z.string().optional(),
  type: z.string().optional(),
  format: z.enum(["text", "number", "integer", "percent", "date", "boolean"]).optional(),
});

export const RenderMarkdownSchema = z.object({
  title: z.string().trim().min(1).max(200),
  markdown: z.string().min(1),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});

export const RenderCodeSchema = z.object({
  title: z.string().trim().min(1).max(200),
  language: z.string().trim().min(1).max(60),
  code: z.string().min(1),
  filename: z.string().trim().min(1).max(200).optional(),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});

export const RenderHtmlSchema = z.object({
  title: z.string().trim().min(1).max(200),
  html: z.string().min(1),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});

export const EditHtmlSchema = z.object({
  itemId: z.string().trim().min(1).max(120),
  edits: z.array(z.object({ find: z.string().min(1), replace: z.string() })).min(1),
  blockId: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().min(1).max(200).optional(),
});

export const RenderTableSchema = z.object({
  title: z.string().trim().min(1).max(200),
  columns: z.array(TableColumnSchemaZ).optional(),
  rows: z.array(z.record(z.string(), z.unknown())).optional(),
  datasetRef: z.string().trim().min(1).max(128).optional(),
  ref: z.string().trim().min(1).max(128).optional(),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});

export const RenderImageSchema = z.object({
  title: z.string().trim().min(1).max(200),
  ref: z.string().trim().min(1).max(128).optional(),
  path: z.string().trim().min(1).max(500).optional(),
  alt: z.string().max(300).optional(),
  caption: z.string().max(500).optional(),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});

export const PlotlyFigureSchema = z.object({
  data: z.array(z.record(z.string(), z.unknown())).min(1),
  layout: z.record(z.string(), z.unknown()).optional(),
});

export const RenderChartSchema = z.object({
  title: z.string().trim().min(1).max(200),
  option: z.record(z.string(), z.unknown()).optional(),
  figure: PlotlyFigureSchema.optional(),
  ref: z.string().trim().min(1).max(128).optional(),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});

export const SlideItemSchemaZ = z.object({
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

export const RenderSlidesSchema = z.object({
  title: z.string().trim().min(1).max(200),
  subtitle: z.string().max(300).optional(),
  slides: z.array(SlideItemSchemaZ).min(1).max(60),
  itemId: z.string().trim().min(1).max(120).optional(),
});

export const EditSlidesSchema = z.object({
  itemId: z.string().trim().min(1).max(120),
  action: z.enum(["insert", "replace", "delete"]),
  targetSlideIds: z.array(z.string().min(1)).optional(),
  slides: z.array(SlideItemSchemaZ).optional(),
  blockId: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().min(1).max(200).optional(),
});

export const RenderUiSchema = z.object({
  title: z.string().trim().min(1).max(200),
  messages: z.array(z.record(z.string(), z.unknown())).min(1),
  itemId: z.string().trim().min(1).max(120).optional(),
});

export const ReportBlockInputSchema = z.discriminatedUnion("kind", [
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

export const RenderReportSchema = z.object({
  title: z.string().trim().min(1).max(200),
  blocks: z.array(ReportBlockInputSchema).min(1).max(MAX_REPORT_BLOCKS),
  itemId: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["replace", "append"]).optional(),
});
