// Lazy-loaded Plotly renderer shared by Canvas `chart` blocks, A2UI `PlotlyChart`, and Artifacts.
import { useEffect, useRef, useState } from "react";
import type { OutcomeRendererSurface } from "@nango/shared";
import { useWorkbenchStore } from "../../store/workbench";

export interface PlotlyViewProps {
  figure: {
    data: unknown[];
    layout?: Record<string, unknown>;
  };
  surface: OutcomeRendererSurface;
}

const HOST_PLOTLY_CONFIG = {
  displaylogo: false,
  responsive: true,
  editable: false,
  modeBarButtonsToRemove: ["sendDataToCloud", "editInChartStudio"],
};

export default function PlotlyView({ figure, surface }: PlotlyViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const theme = useWorkbenchStore((s) => s.theme);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let disposed = false;
    let plotlyMod: {
      purge: (root: HTMLElement) => void;
      Plots: { resize: (root: HTMLElement) => void };
    } | null = null;
    let observer: ResizeObserver | null = null;

    setError(null);
    void import("plotly.js-dist-min")
      .then(async (mod) => {
        if (disposed || !containerRef.current) return;
        const Plotly = mod.default ?? mod;
        plotlyMod = Plotly;
        const isDark = theme === "dark";
        const baseLayout: Record<string, unknown> = {
          paper_bgcolor: "rgba(0,0,0,0)",
          plot_bgcolor: "rgba(0,0,0,0)",
          font: { color: isDark ? "#e4e4e7" : "#18181b" },
          margin: { t: 36, r: 20, b: 40, l: 48 },
          autosize: true,
          ...(figure.layout ?? {}),
        };
        await Plotly.react(containerRef.current, figure.data, baseLayout, HOST_PLOTLY_CONFIG);
        observer = new ResizeObserver(() => {
          if (containerRef.current) Plotly.Plots.resize(containerRef.current);
        });
        observer.observe(containerRef.current);
      })
      .catch((err) => {
        if (!disposed) {
          setError(err instanceof Error ? err.message : "Failed to render Plotly chart");
        }
      });

    return () => {
      disposed = true;
      observer?.disconnect();
      if (plotlyMod && el) {
        try {
          plotlyMod.purge(el);
        } catch {
          // ignore teardown errors
        }
      }
    };
  }, [figure, theme]);

  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
        Plotly render error: {error}
      </div>
    );
  }

  const heightClass = surface === "maximized" || surface === "viewer" ? "h-[520px]" : "h-[280px]";

  return <div ref={containerRef} data-plotly-host="" className={`w-full ${heightClass}`} />;
}
