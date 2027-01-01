// Shared Canvas item, block, and event payload contracts (browser + Node compatible).
import type { BlobRef } from "./events.js";

export const CANVAS_BLOCK_KINDS = [
  "a2ui",
  "chart",
  "table",
  "image",
  "code",
  "markdown",
  "card_list",
  "html",
  "slides",
  "mcp-app",
  "codeflow",
] as const;

export type CanvasBlockKind = (typeof CANVAS_BLOCK_KINDS)[number];

export const EXCLUSIVE_CANVAS_BLOCK_KINDS: ReadonlySet<CanvasBlockKind> = new Set([
  "codeflow",
  "mcp-app",
]);

export type CardListSourceKind = "web" | "kb" | "sql" | "file";

export interface CardListItem {
  index?: number;
  sourceKind?: CardListSourceKind;
  title: string;
  url?: string;
  subtitle?: string;
  snippet?: string;
  meta?: string;
  image?: string;
}

export interface MarkdownBlockPayload {
  markdown: string;
}

export interface CodeBlockPayload {
  language: string;
  code: string;
  filename?: string;
}

export interface HtmlBlockPayload {
  html: string;
}

export interface CardListBlockPayload {
  cards: CardListItem[];
}

export type TableColumnFormat = "text" | "number" | "integer" | "percent" | "date" | "boolean";

export interface TableColumnSchema {
  name: string;
  label?: string;
  type?: string;
  format?: TableColumnFormat;
}

export interface TableBlockPayload {
  columns: TableColumnSchema[];
  rows: Record<string, unknown>[];
  totalRows: number;
  truncated?: boolean;
  datasetRef?: string;
}

export interface ImageBlockPayload {
  blobPath?: string;
  assetUrl?: string;
  mimeType: string;
  alt?: string;
  caption?: string;
}

export type ChartEngine = "echarts" | "plotly";

export interface ChartBlockPayload {
  engine: ChartEngine;
  option?: Record<string, unknown>;
  figure?: {
    data: unknown[];
    layout?: Record<string, unknown>;
  };
}

export interface McpAppCspMeta {
  connectDomains?: string[];
  resourceDomains?: string[];
}

export interface McpAppBlockPayload {
  serverId: string;
  toolName: string;
  rawToolName: string;
  resourceUri: string;
  html: string;
  csp?: McpAppCspMeta;
  toolInput?: unknown;
  toolResult?: unknown;
}

export type SandboxOutputKind = "image" | "plotly" | "echarts" | "table";

export interface SandboxOutputRef {
  ref: string;
  kind: SandboxOutputKind;
  title?: string;
  mimeType?: string;
  sizeBytes?: number;
  blobPath?: string;
  datasetName?: string;
  rowCount?: number;
  columns?: string[];
  traceTypes?: string[];
}

export interface CanvasBlock {
  blockId?: string;
  kind: CanvasBlockKind;
  payload?: unknown;
  blobRef?: BlobRef;
}

export interface CanvasItemProvenance {
  sessionId: string;
  taskId: string;
  runId: string;
  toolCallId?: string;
}

export interface CanvasItem {
  id: string;
  title: string;
  revision: number;
  blocks: CanvasBlock[];
  summary?: string;
  createdAt: string;
  updatedAt: string;
  provenance: CanvasItemProvenance;
}

// Persisted in run_event (`canvas.upsert`). Large `blocks` (> 8 KB) are externalized via BlobStore.
export interface CanvasUpsertPayload {
  itemId: string;
  title: string;
  revision: number;
  blockKinds: CanvasBlockKind[];
  blocks?: CanvasBlock[];
  blobRef?: BlobRef;
  assetBlobPaths?: string[];
  summary?: string;
  provenance: CanvasItemProvenance;
}

export type OutcomeRendererSurface = "card" | "maximized" | "viewer" | "thumbnail";
export type OutcomeRendererMode = "live" | "snapshot";

export const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

export const IMAGE_EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
};

export const ALLOWED_IMAGE_UPLOAD_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export const ALLOWED_RAW_IMAGE_MIMES: ReadonlySet<string> = new Set(Object.keys(IMAGE_EXT_BY_MIME));

// RFC 4180 CSV serialization shared by Parquet export (backend) and DataTable export (UI).
export function rowsToCsv(
  columns: ReadonlyArray<string>,
  rows: ReadonlyArray<Record<string, unknown>>,
): string {
  const escapeCell = (val: unknown): string => {
    if (val === null || val === undefined) return "";
    const str = typeof val === "object" ? JSON.stringify(val) : String(val);
    return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };
  const lines = [columns.map(escapeCell).join(",")];
  for (const row of rows) {
    lines.push(columns.map((col) => escapeCell(row[col])).join(","));
  }
  return lines.join("\r\n");
}
