// Self-owned lightweight DataTable shared by Canvas `table` blocks, A2UI DataTable, and Artifacts.
import { useMemo, useState } from "react";
import type {
  OutcomeRendererMode,
  OutcomeRendererSurface,
  TableBlockPayload,
  TableColumnSchema,
} from "@nango/shared";
import { ArrowDown, ArrowUp, Check, Copy, Download, Maximize2, X } from "lucide-react";
import { getDatasetCsvUrl } from "../../lib/api";
import { cn } from "../../lib/cn";

export interface DataTableProps {
  payload: TableBlockPayload;
  surface: OutcomeRendererSurface;
  mode: OutcomeRendererMode;
  title?: string;
}

type SortDir = "asc" | "desc";

function formatCell(value: unknown, col: TableColumnSchema): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) {
    if (col.format === "percent") return `${(value * 100).toFixed(1)}%`;
    if (col.format === "integer") return Math.round(value).toLocaleString();
    if (col.format === "number")
      return value.toLocaleString(undefined, { maximumFractionDigits: 4 });
    return value.toLocaleString();
  }
  if (col.format === "date" && typeof value === "string") {
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) return new Date(ms).toLocaleDateString();
  }
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function isNumericCol(col: TableColumnSchema): boolean {
  return col.format === "number" || col.format === "integer" || col.format === "percent";
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

function buildMarkdownTable(
  columns: readonly TableColumnSchema[],
  rows: readonly Record<string, unknown>[],
): string {
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const header = `| ${columns.map((c) => esc(c.label ?? c.name)).join(" | ")} |`;
  const sep = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map(
    (r) => `| ${columns.map((c) => esc(formatCell(r[c.name], c))).join(" | ")} |`,
  );
  return [header, sep, ...body].join("\n");
}

function buildCsv(
  columns: readonly TableColumnSchema[],
  rows: readonly Record<string, unknown>[],
): string {
  const esc = (v: unknown) => {
    if (v === null || v === undefined) return "";
    const s = typeof v === "object" ? JSON.stringify(v) : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [columns.map((c) => esc(c.name)).join(",")];
  for (const r of rows) {
    lines.push(columns.map((c) => esc(r[c.name])).join(","));
  }
  return lines.join("\r\n");
}

export function DataTable({ payload, surface, mode, title }: DataTableProps) {
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [copied, setCopied] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  const columns = useMemo(
    () => (Array.isArray(payload.columns) ? payload.columns : []),
    [payload.columns],
  );
  const rawRows = useMemo(() => (Array.isArray(payload.rows) ? payload.rows : []), [payload.rows]);
  const totalRows = payload.totalRows ?? rawRows.length;
  const truncated = Boolean(payload.truncated || rawRows.length < totalRows);
  const canDownloadFullDataset = mode === "live" && Boolean(payload.datasetRef);

  const sortedRows = useMemo(() => {
    if (!sortCol) return rawRows;
    const copy = [...rawRows];
    copy.sort((a, b) => {
      const cmp = compareValues(a[sortCol], b[sortCol]);
      return sortDir === "asc" ? cmp : -cmp;
    });
    return copy;
  }, [rawRows, sortCol, sortDir]);

  function toggleSort(colName: string) {
    if (sortCol !== colName) {
      setSortCol(colName);
      setSortDir("asc");
    } else if (sortDir === "asc") {
      setSortDir("desc");
    } else {
      setSortCol(null);
    }
  }

  async function handleCopyMarkdown() {
    if (columns.length === 0) return;
    await navigator.clipboard.writeText(buildMarkdownTable(columns, sortedRows)).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  function handleDownloadCsv() {
    if (canDownloadFullDataset && payload.datasetRef) {
      const a = document.createElement("a");
      a.href = getDatasetCsvUrl(payload.datasetRef);
      a.download = `${payload.datasetRef}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
    const csv = buildCsv(columns, sortedRows);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(title || "table").replace(/[^a-z0-9_-]+/gi, "_")}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  const toolbar = (
    <div className="flex h-7 items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-2.5">
      <div className="flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground">
        <span className="font-mono">
          {truncated
            ? `Showing ${rawRows.length.toLocaleString()} of ${totalRows.toLocaleString()} rows`
            : `${totalRows.toLocaleString()} row${totalRows === 1 ? "" : "s"}`}
        </span>
        {truncated && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-600 dark:text-amber-400">
            truncated
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          onClick={() => void handleCopyMarkdown()}
          title="Copy Markdown"
          aria-label="Copy Markdown"
          className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
        </button>
        <button
          type="button"
          onClick={handleDownloadCsv}
          title={canDownloadFullDataset ? "Download full CSV" : "Download CSV"}
          aria-label={canDownloadFullDataset ? "Download full CSV" : "Download CSV"}
          className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
        >
          <Download className="h-3 w-3" />
        </button>
        {surface !== "maximized" && (
          <button
            type="button"
            onClick={() => setFullscreen((v) => !v)}
            title={fullscreen ? "Close fullscreen" : "Fullscreen"}
            aria-label={fullscreen ? "Close fullscreen" : "Fullscreen"}
            className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            {fullscreen ? <X className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
          </button>
        )}
      </div>
    </div>
  );

  const tableEl = (
    <table className="w-full border-collapse text-xs">
      <thead className="sticky top-0 z-10 bg-muted/90 backdrop-blur-sm">
        <tr>
          {columns.map((col) => {
            const active = sortCol === col.name;
            const numeric = isNumericCol(col);
            return (
              <th
                key={col.name}
                onClick={() => toggleSort(col.name)}
                className={cn(
                  "cursor-pointer select-none border-b border-r border-border/70 px-2.5 py-1.5 font-medium text-foreground last:border-r-0 hover:bg-accent/60",
                  numeric ? "text-right" : "text-left",
                )}
              >
                <span className="inline-flex items-center gap-1">
                  <span>{col.label ?? col.name}</span>
                  {active &&
                    (sortDir === "asc" ? (
                      <ArrowUp className="h-3 w-3 text-indigo-500" />
                    ) : (
                      <ArrowDown className="h-3 w-3 text-indigo-500" />
                    ))}
                </span>
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {sortedRows.map((row, idx) => (
          <tr key={idx} className="border-b border-border/50 last:border-b-0 hover:bg-muted/30">
            {columns.map((col) => (
              <td
                key={col.name}
                className={cn(
                  "border-r border-border/40 px-2.5 py-1.5 text-foreground/90 last:border-r-0",
                  isNumericCol(col) ? "text-right font-mono tabular-nums" : "text-left",
                )}
              >
                {formatCell(row[col.name], col)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <>
      <div className="overflow-hidden rounded-lg border border-border bg-background">
        {toolbar}
        <div
          className={cn(
            "overflow-auto",
            surface === "maximized" || surface === "viewer" ? "max-h-none" : "max-h-72",
          )}
        >
          {tableEl}
        </div>
      </div>

      {fullscreen && (
        <div
          onClick={() => setFullscreen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[85vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl"
          >
            {toolbar}
            <div className="flex-1 overflow-auto">{tableEl}</div>
          </div>
        </div>
      )}
    </>
  );
}
