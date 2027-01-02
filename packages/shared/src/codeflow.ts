// Shared contracts for complete TableData and deterministic Codeflow execution.
import type { A2uiComponentEntry } from "./a2ui.js";
import type { CanvasBlock, TableColumnSchema } from "./canvas.js";

export interface TableProvenance {
  sourceKind: "sql" | "python" | "inline";
  dataSourceId?: string;
  stepId?: string;
  runId?: string;
}

// Authoritative complete table passed between Codeflow steps (never truncated in intermediate processing).
export interface TableData {
  kind: "table";
  storage: "inline" | "dataset";
  complete: true;
  schema: TableColumnSchema[];
  rowCount: number;
  rows?: Record<string, unknown>[];
  datasetRef?: string;
  provenance?: TableProvenance;
}

export type CodeflowInputType = "date" | "dateRange" | "enum" | "multiEnum" | "number" | "string";

export interface CodeflowInputSpec {
  type: CodeflowInputType;
  label: string;
  default?: unknown;
  options?: string[];
  required?: boolean;
}

export interface CodeflowMeta {
  title: string;
  description?: string;
  version?: number;
  inputs?: Record<string, CodeflowInputSpec>;
}

export interface ParsedCodeflowSource {
  meta: CodeflowMeta;
  view?: A2uiComponentEntry[];
}

export type CodeflowStepKind = "sql" | "python" | "mcp";

export interface CodeflowStep {
  stepId: string;
  kind: CodeflowStepKind;
  label: string;
  inputRefs: string[];
  outputRef?: string;
  rowCount?: number;
  durationMs: number;
  status: "ok" | "error";
  error?: string;
}

export interface CodeflowResultEntrySummary {
  key: string;
  kind: "value" | "table" | "chart" | "image";
  rowCount?: number;
  columns?: string[];
  sampleRows?: Record<string, unknown>[];
  engine?: "echarts" | "plotly";
  valuePreview?: unknown;
}

export interface CodeflowRunSummary {
  status: "completed" | "failed" | "cancelled";
  durationMs: number;
  steps: CodeflowStep[];
  results: CodeflowResultEntrySummary[];
  error?: string;
  failedStepId?: string;
}

export interface CodeflowRunResult {
  runId: string;
  title: string;
  inputs: Record<string, unknown>;
  blocks: CanvasBlock[];
  steps: CodeflowStep[];
  summary: CodeflowRunSummary;
  durationMs: number;
}

export interface CodeflowTaskInput {
  code: string;
  inputs?: Record<string, unknown>;
  slug?: string;
  draftId?: string;
  title?: string;
}
