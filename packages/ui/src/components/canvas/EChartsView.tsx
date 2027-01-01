// Lazy-loaded ECharts renderer shared by Canvas `chart` blocks, A2UI `Chart`, and Artifacts.
import { useEffect, useRef, useState } from "react";
import type { OutcomeRendererSurface } from "@nango/shared";
import { useWorkbenchStore } from "../../store/workbench";

export interface EChartsViewProps {
  option: Record<string, unknown>;
  surface: OutcomeRendererSurface;
}

function withSafeTooltip(option: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = {
    backgroundColor: "transparent",
    ...option,
  };
  if (next.tooltip && typeof next.tooltip === "object" && !Array.isArray(next.tooltip)) {
    next.tooltip = {
      ...(next.tooltip as Record<string, unknown>),
      renderMode: "richText",
    };
  } else if (next.tooltip === undefined) {
    next.tooltip = { trigger: "axis", renderMode: "richText" };
  }
  return next;
}

export default function EChartsView({ option, surface }: EChartsViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const theme = useWorkbenchStore((s) => s.theme);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let disposed = false;
    let chartInstance: { dispose: () => void; resize: () => void } | null = null;
    let observer: ResizeObserver | null = null;

    setError(null);
    void import("echarts")
      .then((echarts) => {
        if (disposed || !containerRef.current) return;
        const chart = echarts.init(containerRef.current, theme === "dark" ? "dark" : undefined, {
          renderer: "canvas",
        });
        chartInstance = chart;
        chart.setOption(withSafeTooltip(option), true);
        observer = new ResizeObserver(() => {
          chart.resize();
        });
        observer.observe(containerRef.current);
      })
      .catch((err) => {
        if (!disposed) {
          setError(err instanceof Error ? err.message : "Failed to render ECharts chart");
        }
      });

    return () => {
      disposed = true;
      observer?.disconnect();
      chartInstance?.dispose();
    };
  }, [option, theme]);

  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
        ECharts render error: {error}
      </div>
    );
  }

  const heightClass = surface === "maximized" || surface === "viewer" ? "h-[520px]" : "h-[280px]";

  return <div ref={containerRef} data-echarts-host="" className={`w-full ${heightClass}`} />;
}
