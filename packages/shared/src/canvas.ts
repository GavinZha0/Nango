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
  summary?: string;
  provenance: CanvasItemProvenance;
}

export type OutcomeRendererSurface = "card" | "maximized" | "viewer" | "thumbnail";
export type OutcomeRendererMode = "live" | "snapshot";
