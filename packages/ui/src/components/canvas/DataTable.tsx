// Self-owned lightweight DataTable shared by Canvas `table` blocks, A2UI DataTable, and Artifacts.
import { useMemo, useState } from "react";
import type {
  OutcomeRendererMode,
  OutcomeRendererSurface,
  TableBlockPayload,
  TableColumnSchema,
} from "@nango/shared";
import { ArrowDown, ArrowUp } from "lucide-react";
import { cn } from "../../lib/cn";

export interface DataTableProps {
  payload: TableBlockPayload;
  surface: OutcomeRendererSurface;
  mode: OutcomeRendererMode;
  title?: string;
  className?: string;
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

export function DataTable({ payload, surface, className }: DataTableProps) {
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<SortDir>("asc");

  const columns = useMemo(
    () => (Array.isArray(payload.columns) ? payload.columns : []),
    [payload.columns],
  );
  const rawRows = useMemo(() => (Array.isArray(payload.rows) ? payload.rows : []), [payload.rows]);
  const totalRows = payload.totalRows ?? rawRows.length;
  const truncated = Boolean(payload.truncated || rawRows.length < totalRows);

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

  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden rounded-lg border border-border bg-background",
        className,
      )}
    >
      <div
        className={cn(
          "min-h-0 flex-1 overflow-auto",
          surface === "maximized" || surface === "viewer" ? "max-h-none" : "max-h-full",
        )}
      >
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
      </div>
      {truncated && (
        <div className="shrink-0 border-t border-border/60 bg-muted/30 px-2.5 py-1 font-mono text-[10px] text-muted-foreground">
          Showing {rawRows.length.toLocaleString()} of {totalRows.toLocaleString()} rows (truncated)
        </div>
      )}
    </div>
  );
}
