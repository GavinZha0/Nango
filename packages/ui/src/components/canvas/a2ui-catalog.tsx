// Nango A2UI v1.0 custom catalog extending the official basic catalog with shared Canvas components.
import { Suspense, createContext, lazy, useContext } from "react";
import { createComponentImplementation, type ReactCatalogComponent } from "@a2ui/react";
import { Catalog, basicCatalog, injectBasicCatalogStyles } from "@a2ui/web_core/v1_0";
import {
  NANGO_A2UI_CATALOG_ID,
  type OutcomeRendererMode,
  type OutcomeRendererSurface,
  type TableBlockPayload,
} from "@nango/shared";
import { TrendingDown, TrendingUp } from "lucide-react";
import { DataTable } from "./DataTable";

export const A2uiDisplayContext = createContext<{
  surface: OutcomeRendererSurface;
  mode: OutcomeRendererMode;
}>({ surface: "card", mode: "live" });

const LazyEChartsView = lazy(() => import("./EChartsView"));
const LazyPlotlyView = lazy(() => import("./PlotlyView"));

const customSchemaCatalog = Catalog.fromJson(
  {
    $id: NANGO_A2UI_CATALOG_ID,
    components: {
      Chart: {
        type: "object",
        properties: {
          option: { type: "object" },
          dataset: { type: "array" },
        },
        required: ["option"],
      },
      PlotlyChart: {
        type: "object",
        properties: {
          figure: { type: "object" },
        },
        required: ["figure"],
      },
      DataTable: {
        type: "object",
        properties: {
          columns: { type: "array" },
          rows: { type: "array" },
          totalRows: { type: "number" },
          truncated: { type: "boolean" },
          datasetRef: { type: "string" },
          title: { type: "string" },
        },
        required: ["rows"],
      },
      KpiCard: {
        type: "object",
        properties: {
          label: { type: "string" },
          value: {},
          delta: { type: "string" },
          trend: { type: "string", enum: ["up", "down", "neutral"] },
        },
        required: ["label", "value"],
      },
    },
  },
  "v1.0",
);

const chartApi = customSchemaCatalog.components.get("Chart")!;
const plotlyChartApi = customSchemaCatalog.components.get("PlotlyChart")!;
const dataTableApi = customSchemaCatalog.components.get("DataTable")!;
const kpiCardApi = customSchemaCatalog.components.get("KpiCard")!;

const ChartImpl = createComponentImplementation(chartApi, ({ props }) => {
  const { surface } = useContext(A2uiDisplayContext);
  const p = props as { option?: Record<string, unknown>; dataset?: unknown[] };
  if (!p.option || typeof p.option !== "object") return null;
  const mergedOption: Record<string, unknown> = Array.isArray(p.dataset)
    ? {
        ...p.option,
        dataset: {
          ...(p.option.dataset && typeof p.option.dataset === "object"
            ? (p.option.dataset as Record<string, unknown>)
            : {}),
          source: p.dataset,
        },
      }
    : p.option;
  return (
    <Suspense
      fallback={
        <div className="flex h-[280px] items-center justify-center text-xs text-muted-foreground">
          Loading chart…
        </div>
      }
    >
      <LazyEChartsView option={mergedOption} surface={surface} />
    </Suspense>
  );
});

const PlotlyChartImpl = createComponentImplementation(plotlyChartApi, ({ props }) => {
  const { surface } = useContext(A2uiDisplayContext);
  const p = props as { figure?: { data: unknown[]; layout?: Record<string, unknown> } };
  if (!p.figure || !Array.isArray(p.figure.data)) return null;
  return (
    <Suspense
      fallback={
        <div className="flex h-[280px] items-center justify-center text-xs text-muted-foreground">
          Loading chart…
        </div>
      }
    >
      <LazyPlotlyView figure={p.figure} surface={surface} />
    </Suspense>
  );
});

const DataTableImpl = createComponentImplementation(dataTableApi, ({ props }) => {
  const { surface, mode } = useContext(A2uiDisplayContext);
  const p = props as Partial<TableBlockPayload> & { title?: string };
  const rows = Array.isArray(p.rows) ? p.rows : [];
  const columns =
    Array.isArray(p.columns) && p.columns.length > 0
      ? p.columns
      : rows[0]
        ? Object.keys(rows[0]).map((name) => ({ name }))
        : [];
  return (
    <DataTable
      payload={{
        columns,
        rows,
        totalRows: typeof p.totalRows === "number" ? p.totalRows : rows.length,
        truncated: p.truncated,
        datasetRef: p.datasetRef,
      }}
      surface={surface}
      mode={mode}
      title={p.title}
    />
  );
});

const KpiCardImpl = createComponentImplementation(kpiCardApi, ({ props }) => {
  const p = props as {
    label?: string;
    value?: unknown;
    delta?: string;
    trend?: "up" | "down" | "neutral";
  };
  const formattedValue =
    typeof p.value === "number" ? p.value.toLocaleString() : String(p.value ?? "—");
  const trendColor =
    p.trend === "up"
      ? "text-emerald-600 dark:text-emerald-400"
      : p.trend === "down"
        ? "text-destructive"
        : "text-muted-foreground";
  return (
    <div className="rounded-lg border border-border bg-muted/20 p-3">
      <div className="text-[11px] font-medium text-muted-foreground">{p.label ?? ""}</div>
      <div className="mt-1 font-mono text-xl font-semibold tracking-tight text-foreground">
        {formattedValue}
      </div>
      {p.delta && (
        <div
          className={`mt-1 inline-flex items-center gap-1 text-[11px] font-medium ${trendColor}`}
        >
          {p.trend === "up" && <TrendingUp className="h-3 w-3" />}
          {p.trend === "down" && <TrendingDown className="h-3 w-3" />}
          <span>{p.delta}</span>
        </div>
      )}
    </div>
  );
});

let cachedCatalog: Catalog<ReactCatalogComponent> | null = null;
let stylesInjected = false;

export function getNangoA2uiCatalog(): Catalog<ReactCatalogComponent> {
  if (!stylesInjected && typeof document !== "undefined") {
    injectBasicCatalogStyles();
    stylesInjected = true;
  }
  if (!cachedCatalog) {
    const components: ReactCatalogComponent[] = [
      ...basicCatalog.components.values(),
      ChartImpl,
      PlotlyChartImpl,
      DataTableImpl,
      KpiCardImpl,
    ];
    cachedCatalog = new Catalog<ReactCatalogComponent>(NANGO_A2UI_CATALOG_ID, "v1.0", components, [
      ...basicCatalog.functions.values(),
    ]);
  }
  return cachedCatalog;
}
