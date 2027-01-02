// Unified Canvas & Artifact block renderer registry (Phase 1: markdown, code, html, card_list).
import { Suspense, lazy, useState, type ReactNode } from "react";
import type {
  A2uiBlockPayload,
  CanvasBlock,
  CanvasBlockKind,
  CardListBlockPayload,
  ChartBlockPayload,
  CodeBlockPayload,
  CodeflowBlockPayload,
  HtmlBlockPayload,
  ImageBlockPayload,
  MarkdownBlockPayload,
  McpAppBlockPayload,
  OutcomeRenderer,
  OutcomeRendererContext,
  SlidesBlockPayload,
  TableBlockPayload,
} from "@nango/shared";
import { ExternalLink } from "lucide-react";
import { getBlobRawUrl } from "../../lib/api";
import { MessageResponse } from "../ai-elements/message";
import { ImageLightbox } from "../shared/ImageLightbox";
import { CodeView } from "./CodeView";
import { CodeflowView } from "./CodeflowView";
import { DataTable } from "./DataTable";
import { McpAppView } from "./McpAppView";
import { SlidesView } from "./SlidesView";

const LazyA2uiView = lazy(() => import("./A2uiView"));
const LazyEChartsView = lazy(() => import("./EChartsView"));
const LazyPlotlyView = lazy(() => import("./PlotlyView"));

const DEFAULT_HTML_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none';";

// SECURITY: Inject strict default CSP into srcdoc HTML rendered inside an opaque-origin iframe.
function buildSandboxedSrcDoc(rawHtml: string): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${DEFAULT_HTML_CSP}">`;
  if (/<head[\s>]/i.test(rawHtml)) {
    return rawHtml.replace(/<head([^>]*)>/i, `<head$1>${cspMeta}`);
  }
  if (/<html[\s>]/i.test(rawHtml)) {
    return rawHtml.replace(/<html([^>]*)>/i, `<html$1><head>${cspMeta}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${cspMeta}</head><body>${rawHtml}</body></html>`;
}

const markdownRenderer: OutcomeRenderer<ReactNode> = {
  kind: "markdown",
  render(block) {
    const payload = (block.payload ?? {}) as Partial<MarkdownBlockPayload>;
    return <MessageResponse>{String(payload.markdown ?? "")}</MessageResponse>;
  },
};

const codeRenderer: OutcomeRenderer<ReactNode> = {
  kind: "code",
  render(block, ctx) {
    const payload = (block.payload ?? {}) as Partial<CodeBlockPayload>;
    return (
      <CodeView
        code={String(payload.code ?? "")}
        className={
          ctx.surface === "card" || ctx.surface === "maximized" ? "min-h-0 flex-1" : undefined
        }
        maxHeightClass={
          ctx.surface === "maximized" || ctx.surface === "viewer" ? "max-h-none" : "max-h-full"
        }
      />
    );
  },
};

const htmlRenderer: OutcomeRenderer<ReactNode> = {
  kind: "html",
  render(block, ctx) {
    const payload = (block.payload ?? {}) as Partial<HtmlBlockPayload>;
    const srcDoc = buildSandboxedSrcDoc(String(payload.html ?? ""));
    const heightClass =
      ctx.surface === "maximized" || ctx.surface === "viewer" ? "h-full min-h-[480px]" : "h-72";
    // SECURITY: Opaque origin (allow-scripts WITHOUT allow-same-origin) blocks host cookies/storage/API access.
    return (
      <iframe
        title={ctx.title ?? "HTML deliverable"}
        srcDoc={srcDoc}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        className={`w-full rounded-lg border border-border bg-white ${heightClass}`}
      />
    );
  },
};

const cardListRenderer: OutcomeRenderer<ReactNode> = {
  kind: "card_list",
  render(block) {
    const payload = (block.payload ?? {}) as Partial<CardListBlockPayload>;
    const cards = Array.isArray(payload.cards) ? payload.cards : [];
    return (
      <div className="space-y-2">
        {cards.map((card, idx) => {
          const safeUrl = card.url && /^https?:\/\//i.test(card.url) ? card.url : undefined;
          return (
            <div
              key={`${card.title}_${idx}`}
              className="rounded-lg border border-border/80 bg-muted/20 p-2.5 text-xs transition hover:bg-muted/40"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  {safeUrl ? (
                    <a
                      href={safeUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
                    >
                      <span className="truncate">{card.title}</span>
                      <ExternalLink className="h-3 w-3 shrink-0 text-muted-foreground" />
                    </a>
                  ) : (
                    <div className="font-medium text-foreground">{card.title}</div>
                  )}
                  {card.subtitle && (
                    <div className="mt-0.5 text-[11px] text-muted-foreground">{card.subtitle}</div>
                  )}
                </div>
                {card.sourceKind && (
                  <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
                    {card.sourceKind}
                  </span>
                )}
              </div>
              {card.snippet && (
                <p className="mt-1.5 line-clamp-3 leading-relaxed text-muted-foreground">
                  {card.snippet}
                </p>
              )}
              {card.meta && (
                <div className="mt-1 text-[10px] text-muted-foreground/80">{card.meta}</div>
              )}
            </div>
          );
        })}
      </div>
    );
  },
};

function ImageBlockView({
  payload,
  surface,
}: {
  payload: Partial<ImageBlockPayload>;
  surface: OutcomeRendererContext["surface"];
}) {
  const [enlarged, setEnlarged] = useState(false);
  const src = payload.assetUrl
    ? payload.assetUrl
    : payload.blobPath
      ? getBlobRawUrl(payload.blobPath, payload.mimeType ?? "image/webp")
      : null;
  if (!src) {
    return <div className="text-xs text-muted-foreground">Missing image payload.</div>;
  }
  // SECURITY: Always render images (including SVG) through <img>, never inline SVG.
  return (
    <>
      <figure className="flex flex-col items-center gap-1.5">
        <button
          type="button"
          onClick={() => setEnlarged(true)}
          className="group relative overflow-hidden rounded-lg border border-border bg-muted/20"
        >
          <img
            src={src}
            alt={payload.alt ?? payload.caption ?? "Canvas image"}
            className={
              surface === "maximized" || surface === "viewer"
                ? "max-h-[75vh] w-auto object-contain"
                : "max-h-72 w-auto object-contain"
            }
          />
        </button>
        {payload.caption && (
          <figcaption className="text-center text-[11px] text-muted-foreground">
            {payload.caption}
          </figcaption>
        )}
      </figure>

      {enlarged && (
        <ImageLightbox
          src={src}
          alt={payload.alt ?? payload.caption ?? "Canvas image"}
          onClose={() => setEnlarged(false)}
        />
      )}
    </>
  );
}

const tableRenderer: OutcomeRenderer<ReactNode> = {
  kind: "table",
  render(block, ctx) {
    const payload = (block.payload ?? {}) as TableBlockPayload;
    return (
      <DataTable
        payload={payload}
        surface={ctx.surface}
        mode={ctx.mode}
        title={ctx.title}
        className={
          ctx.surface === "card" || ctx.surface === "maximized" ? "min-h-0 flex-1" : undefined
        }
      />
    );
  },
};

const imageRenderer: OutcomeRenderer<ReactNode> = {
  kind: "image",
  render(block, ctx) {
    const payload = (block.payload ?? {}) as Partial<ImageBlockPayload>;
    return <ImageBlockView payload={payload} surface={ctx.surface} />;
  },
};

const chartRenderer: OutcomeRenderer<ReactNode> = {
  kind: "chart",
  render(block, ctx) {
    const payload = (block.payload ?? {}) as Partial<ChartBlockPayload>;
    const fallback = (
      <div className="flex h-[280px] items-center justify-center text-xs text-muted-foreground">
        Loading chart…
      </div>
    );
    if (payload.engine === "plotly" && payload.figure) {
      return (
        <Suspense fallback={fallback}>
          <LazyPlotlyView figure={payload.figure} surface={ctx.surface} />
        </Suspense>
      );
    }
    if (payload.option) {
      return (
        <Suspense fallback={fallback}>
          <LazyEChartsView option={payload.option} surface={ctx.surface} />
        </Suspense>
      );
    }
    return <div className="text-xs text-muted-foreground">Missing chart payload.</div>;
  },
};

const a2uiRenderer: OutcomeRenderer<ReactNode> = {
  kind: "a2ui",
  render(block, ctx) {
    const payload = (block.payload ?? {}) as Partial<A2uiBlockPayload>;
    if (!payload.surfaceId || !Array.isArray(payload.messages)) {
      return <div className="text-xs text-muted-foreground">Missing A2UI payload.</div>;
    }
    return (
      <Suspense
        fallback={
          <div className="py-6 text-center text-xs text-muted-foreground">Loading surface…</div>
        }
      >
        <LazyA2uiView payload={payload as A2uiBlockPayload} surface={ctx.surface} mode={ctx.mode} />
      </Suspense>
    );
  },
};

const slidesRenderer: OutcomeRenderer<ReactNode> = {
  kind: "slides",
  render(block, ctx) {
    const payload = (block.payload ?? {}) as Partial<SlidesBlockPayload>;
    if (!payload.doc) {
      return <div className="text-xs text-muted-foreground">Missing slide deck payload.</div>;
    }
    return <SlidesView payload={payload as SlidesBlockPayload} surface={ctx.surface} />;
  },
};

const mcpAppRenderer: OutcomeRenderer<ReactNode> = {
  kind: "mcp-app",
  render(block, ctx) {
    const payload = (block.payload ?? {}) as Partial<McpAppBlockPayload>;
    if (!payload.html || !payload.serverId) {
      return <div className="text-xs text-muted-foreground">Missing MCP App payload.</div>;
    }
    return (
      <McpAppView payload={payload as McpAppBlockPayload} surface={ctx.surface} mode={ctx.mode} />
    );
  },
};

const codeflowRenderer: OutcomeRenderer<ReactNode> = {
  kind: "codeflow",
  render(block, ctx) {
    const payload = (block.payload ?? {}) as Partial<CodeflowBlockPayload>;
    if (!payload.code || !payload.draftId) {
      return <div className="text-xs text-muted-foreground">Missing codeflow payload.</div>;
    }
    return (
      <CodeflowView
        payload={payload as CodeflowBlockPayload}
        surface={ctx.surface}
        mode={ctx.mode}
        itemId={ctx.itemId}
      />
    );
  },
};

const registry = new Map<CanvasBlockKind, OutcomeRenderer<ReactNode>>([
  [a2uiRenderer.kind, a2uiRenderer],
  [markdownRenderer.kind, markdownRenderer],
  [codeRenderer.kind, codeRenderer],
  [htmlRenderer.kind, htmlRenderer],
  [cardListRenderer.kind, cardListRenderer],
  [tableRenderer.kind, tableRenderer],
  [imageRenderer.kind, imageRenderer],
  [chartRenderer.kind, chartRenderer],
  [slidesRenderer.kind, slidesRenderer],
  [mcpAppRenderer.kind, mcpAppRenderer],
  [codeflowRenderer.kind, codeflowRenderer],
]);

export function registerOutcomeRenderer(renderer: OutcomeRenderer<ReactNode>): void {
  registry.set(renderer.kind, renderer);
}

export function renderCanvasBlock(block: CanvasBlock, ctx: OutcomeRendererContext): ReactNode {
  const renderer = registry.get(block.kind);
  if (!renderer) {
    return (
      <div className="rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground">
        Renderer for <code className="font-mono">{block.kind}</code> is not available yet.
      </div>
    );
  }
  return renderer.render(block, ctx);
}
