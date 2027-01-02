import { isAbsolute, relative, resolve } from "node:path";
import type {
  A2uiBlockPayload,
  CanvasBlock,
  CardListItem,
  ChartBlockPayload,
  ImageBlockPayload,
  McpAppBlockPayload,
  SlidesBlockPayload,
  TableBlockPayload,
  TableColumnSchema,
} from "@nango/shared";

const JS_FN_STRING_RE = /^\s*(?:async\s+)?(?:function\s*\(|\(?[\w,\s]*\)?\s*=>)/;
const REMOTE_URL_RE = /(?:^|image:\/\/)\s*(?:https?:)?\/\//i;
const IMAGE_PROP_KEYS = new Set(["image", "icon", "symbol"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function summarizeBlocks(blocks: readonly CanvasBlock[]): string {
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
      const n = (b.payload as Partial<SlidesBlockPayload> | undefined)?.doc?.slides?.length ?? 0;
      return `${n} slide${n === 1 ? "" : "s"}`;
    }
    if (b.kind === "mcp-app") {
      const sid = (b.payload as Partial<McpAppBlockPayload> | undefined)?.serverId;
      return sid ? `mcp-app · ${sid}` : "mcp-app";
    }
    if (b.kind === "codeflow") {
      const p = b.payload as { status?: string; steps?: unknown[] } | undefined;
      const n = p?.steps?.length ?? 0;
      return n > 0
        ? `codeflow · ${n} step${n === 1 ? "" : "s"}`
        : `codeflow · ${p?.status ?? "draft"}`;
    }
    if (b.kind === "a2ui") {
      const sid = (b.payload as Partial<A2uiBlockPayload> | undefined)?.surfaceId;
      return sid ? `a2ui · ${sid}` : "a2ui";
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
      const n = (b.payload as { cards?: CardListItem[] } | undefined)?.cards?.length ?? 0;
      return `${n} item${n === 1 ? "" : "s"}`;
    }
    return b.kind;
  }
  const uniqueKinds = [...new Set(blocks.map((b) => b.kind))];
  return `${blocks.length} blocks · ${uniqueKinds.join(", ")}`;
}

export function inferColumnsFromRows(
  rows: readonly Record<string, unknown>[],
): TableColumnSchema[] {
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

export function capRowsToByteBudget(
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

export function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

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
        if (FORBIDDEN_KEYS.has(k)) return `Forbidden key '${k}' in ECharts option at '${path}'.`;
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
    if (next.indexOf(edit.find, first + edit.find.length) !== -1) {
      return {
        ok: false,
        error: `Edit #${i + 1}: target snippet matched multiple times; include more surrounding context.`,
      };
    }
    next = next.slice(0, first) + edit.replace + next.slice(first + edit.find.length);
  }
  return { ok: true, html: next };
}
