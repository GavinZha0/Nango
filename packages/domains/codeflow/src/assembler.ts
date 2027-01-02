// Assemble Codeflow results into CanvasBlock[] (auto-layout or A2UI template) and bounded run summary.
// Complete data is preserved in Parquet generations; only the UI DataTable display slice is capped at 300 rows.
import type { ParquetSlotCache } from "@nango/domain-datasource";
import {
  A2UI_CANVAS_DISPLAY_SET,
  A2UI_SPEC_VERSION,
  NANGO_A2UI_CATALOG_ID,
  validateA2uiMessages,
  type A2uiComponentEntry,
  type CanvasBlock,
  type ChartBlockPayload,
  type CodeflowResultEntrySummary,
  type CodeflowRunSummary,
  type CodeflowStep,
  type ImageBlockPayload,
  type TableBlockPayload,
  type TableData,
} from "@nango/shared";

const UI_TABLE_DISPLAY_LIMIT = 300;

function isTableData(v: unknown): v is TableData {
  return Boolean(v && typeof v === "object" && (v as { kind?: unknown }).kind === "table");
}

function isChartResult(
  v: unknown,
): v is { kind: "chart"; engine: "echarts" | "plotly"; option?: unknown; figure?: unknown } {
  return Boolean(v && typeof v === "object" && (v as { kind?: unknown }).kind === "chart");
}

function isImageResult(
  v: unknown,
): v is { kind: "image"; blobPath: string; mimeType: string; alt?: string; caption?: string } {
  return Boolean(
    v &&
    typeof v === "object" &&
    (v as { kind?: unknown }).kind === "image" &&
    typeof (v as { blobPath?: unknown }).blobPath === "string",
  );
}

async function projectTableForUi(
  table: TableData,
  userId: string,
  parquetCache: ParquetSlotCache,
): Promise<TableBlockPayload> {
  const columns = table.schema.map((c) => ({ name: c.name, type: c.type }));
  let rows: Record<string, unknown>[];
  if (table.rows && table.rows.length > 0) {
    rows = table.rows.slice(0, UI_TABLE_DISPLAY_LIMIT);
  } else if (table.datasetRef && table.rowCount > 0) {
    const slice = await parquetCache.readSlot(userId, table.datasetRef, UI_TABLE_DISPLAY_LIMIT);
    rows = slice.rows;
  } else {
    rows = [];
  }
  return {
    columns,
    rows,
    totalRows: table.rowCount,
    truncated: rows.length < table.rowCount,
    ...(table.datasetRef ? { datasetRef: table.datasetRef } : {}),
  };
}

export async function assembleCodeflowOutput(opts: {
  results: Record<string, unknown>;
  view?: A2uiComponentEntry[];
  steps: CodeflowStep[];
  durationMs: number;
  userId: string;
  parquetCache: ParquetSlotCache;
}): Promise<{ blocks: CanvasBlock[]; summary: CodeflowRunSummary }> {
  const entries = Object.entries(opts.results);
  const entrySummaries: CodeflowResultEntrySummary[] = [];
  const dataModel: Record<string, unknown> = {};
  const autoBlocks: CanvasBlock[] = [];
  const scalarLines: string[] = [];

  for (const [key, val] of entries) {
    if (isTableData(val)) {
      const uiTable = await projectTableForUi(val, opts.userId, opts.parquetCache);
      dataModel[key] = uiTable;
      autoBlocks.push({ blockId: key, kind: "table", payload: uiTable });
      entrySummaries.push({
        key,
        kind: "table",
        rowCount: val.rowCount,
        columns: val.schema.map((c) => c.name),
        sampleRows: uiTable.rows.slice(0, 5),
      });
    } else if (isChartResult(val)) {
      const payload: ChartBlockPayload =
        val.engine === "plotly"
          ? { engine: "plotly", figure: val.figure as ChartBlockPayload["figure"] }
          : { engine: "echarts", option: val.option as ChartBlockPayload["option"] };
      dataModel[key] = val.engine === "plotly" ? val.figure : val.option;
      autoBlocks.push({ blockId: key, kind: "chart", payload });
      entrySummaries.push({ key, kind: "chart", engine: val.engine });
    } else if (isImageResult(val)) {
      const payload: ImageBlockPayload = {
        blobPath: val.blobPath,
        mimeType: val.mimeType,
        ...(val.alt ? { alt: val.alt } : {}),
        ...(val.caption ? { caption: val.caption } : {}),
      };
      dataModel[key] =
        `/api/blobs/raw?path=${encodeURIComponent(val.blobPath)}&mime=${encodeURIComponent(val.mimeType)}`;
      autoBlocks.push({ blockId: key, kind: "image", payload });
      entrySummaries.push({ key, kind: "image" });
    } else {
      dataModel[key] = val;
      if (typeof val === "string" && val.includes("\n")) {
        autoBlocks.push({ blockId: key, kind: "markdown", payload: { markdown: val } });
      } else {
        scalarLines.push(
          `- **${key}**: ${typeof val === "object" ? JSON.stringify(val) : String(val)}`,
        );
      }
      entrySummaries.push({ key, kind: "value", valuePreview: val });
    }
  }

  if (scalarLines.length > 0) {
    autoBlocks.unshift({
      blockId: "_values",
      kind: "markdown",
      payload: { markdown: scalarLines.join("\n") },
    });
  }

  let blocks: CanvasBlock[] = autoBlocks;
  if (opts.view && opts.view.length > 0) {
    const checked = validateA2uiMessages(
      [
        {
          version: A2UI_SPEC_VERSION,
          createSurface: {
            surfaceId: "codeflow_view",
            catalogId: NANGO_A2UI_CATALOG_ID,
            components: opts.view,
            dataModel,
          },
        },
      ],
      A2UI_CANVAS_DISPLAY_SET,
      { fallbackSurfaceId: "codeflow_view" },
    );
    if (checked.ok) {
      blocks = [
        {
          blockId: "codeflow_view",
          kind: "a2ui",
          payload: {
            specVersion: A2UI_SPEC_VERSION,
            surfaceId: checked.surfaceId,
            catalogId: NANGO_A2UI_CATALOG_ID,
            messages: checked.messages,
          },
        },
      ];
    }
  }

  return {
    blocks,
    summary: {
      status: "completed",
      durationMs: opts.durationMs,
      steps: opts.steps,
      results: entrySummaries,
    },
  };
}
