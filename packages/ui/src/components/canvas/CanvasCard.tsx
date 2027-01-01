import { useEffect, useRef, useState } from "react";
import {
  IMAGE_EXT_BY_MIME,
  rowsToCsv,
  type CanvasBlockKind,
  type CanvasItem,
  type ChartBlockPayload,
  type CodeBlockPayload,
  type HtmlBlockPayload,
  type ImageBlockPayload,
  type MarkdownBlockPayload,
  type SavedCanvasArtifactRef,
  type TableBlockPayload,
} from "@nango/shared";
import {
  AppWindow,
  BarChart3,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Download,
  FileCode2,
  FileText,
  Image,
  Layers,
  List,
  Maximize2,
  Minimize2,
  Presentation,
  RefreshCw,
  Save,
  Sparkles,
  Table2,
} from "lucide-react";
import { getBlobRawUrl, getDatasetCsvUrl } from "../../lib/api";
import { cn } from "../../lib/cn";
import { CODE_EXT_MAP, downloadTextFile } from "../../lib/file-utils";
import { useWorkbenchStore } from "../../store/workbench";
import { BlockList } from "./BlockList";

const EXPORTABLE_KINDS: ReadonlySet<CanvasBlockKind> = new Set([
  "code",
  "table",
  "chart",
  "image",
  "markdown",
  "html",
]);

function sanitizeFilename(name: string, fallback: string): string {
  const clean = name.trim().replace(/[<>:"/\\|?*\s]+/g, "_");
  return clean || fallback;
}

function triggerDownloadUrl(url: string, filename: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function getExportTitle(item: CanvasItem): string | null {
  if (item.blocks.length !== 1) return null;
  const block = item.blocks[0];
  if (!block || !EXPORTABLE_KINDS.has(block.kind)) return null;
  if (block.kind === "chart") return "Export PNG";
  if (block.kind === "table") {
    const p = block.payload as Partial<TableBlockPayload> | undefined;
    return p?.datasetRef ? "Download full CSV" : "Download CSV";
  }
  if (block.kind === "image") return "Download image";
  return "Download file";
}

async function exportCanvasItem(
  item: CanvasItem,
  cardEl: HTMLElement | null,
  theme: "light" | "dark",
): Promise<void> {
  if (item.blocks.length !== 1) return;
  const block = item.blocks[0];
  if (!block) return;
  const baseName = sanitizeFilename(item.title, block.kind);

  if (block.kind === "code") {
    const p = (block.payload ?? {}) as Partial<CodeBlockPayload>;
    const lang = (p.language ?? "txt").toLowerCase();
    const ext = CODE_EXT_MAP[lang] ?? (lang || "txt");
    downloadTextFile(String(p.code ?? ""), p.filename || `${baseName}.${ext}`);
    return;
  }

  if (block.kind === "table") {
    const p = (block.payload ?? {}) as Partial<TableBlockPayload>;
    if (p.datasetRef) {
      triggerDownloadUrl(getDatasetCsvUrl(p.datasetRef), `${baseName}.csv`);
      return;
    }
    const cols = Array.isArray(p.columns) ? p.columns.map((c) => c.name) : [];
    const rows = Array.isArray(p.rows) ? p.rows : [];
    downloadTextFile(rowsToCsv(cols, rows), `${baseName}.csv`, "text/csv;charset=utf-8;");
    return;
  }

  if (block.kind === "markdown") {
    const p = (block.payload ?? {}) as Partial<MarkdownBlockPayload>;
    downloadTextFile(String(p.markdown ?? ""), `${baseName}.md`, "text/markdown;charset=utf-8;");
    return;
  }

  if (block.kind === "html") {
    const p = (block.payload ?? {}) as Partial<HtmlBlockPayload>;
    downloadTextFile(String(p.html ?? ""), `${baseName}.html`, "text/html;charset=utf-8;");
    return;
  }

  if (block.kind === "image") {
    const p = (block.payload ?? {}) as Partial<ImageBlockPayload>;
    const src = p.assetUrl
      ? p.assetUrl
      : p.blobPath
        ? getBlobRawUrl(p.blobPath, p.mimeType ?? "image/webp")
        : null;
    if (!src) return;
    const ext = (p.mimeType && IMAGE_EXT_BY_MIME[p.mimeType]) || "png";
    triggerDownloadUrl(src, `${baseName}.${ext}`);
    return;
  }

  if (block.kind === "chart" && cardEl) {
    const p = (block.payload ?? {}) as Partial<ChartBlockPayload>;
    if (p.engine === "plotly" || "figure" in p) {
      const host = cardEl.querySelector<HTMLElement>("[data-plotly-host]");
      if (!host) return;
      const mod = await import("plotly.js-dist-min");
      const Plotly = (mod.default ?? mod) as unknown as {
        toImage: (el: HTMLElement, opts: { format: string; scale: number }) => Promise<string>;
      };
      const url = await Plotly.toImage(host, { format: "png", scale: 2 });
      triggerDownloadUrl(url, `${baseName}.png`);
      return;
    }
    const host = cardEl.querySelector<HTMLElement>("[data-echarts-host]");
    if (!host) return;
    const echarts = await import("echarts");
    const chart = echarts.getInstanceByDom(host);
    if (!chart) return;
    const url = chart.getDataURL({
      type: "png",
      pixelRatio: 2,
      backgroundColor: theme === "dark" ? "#09090b" : "#ffffff",
    });
    triggerDownloadUrl(url, `${baseName}.png`);
  }
}

function formatCodeLangBadge(language?: string): string | null {
  const key = language?.trim().toLowerCase();
  if (!key) return null;
  const short = CODE_EXT_MAP[key] ?? key;
  return short.length <= 4 ? short : short.slice(0, 4);
}

export function CanvasKindIcon({
  kinds,
  codeLanguage,
  className = "h-3.5 w-3.5",
}: {
  kinds: readonly CanvasBlockKind[];
  codeLanguage?: string;
  className?: string;
}) {
  if (kinds.length > 1) return <Layers className={className} />;
  const first = kinds[0];
  if (first === "a2ui") return <Sparkles className={className} />;
  if (first === "slides") return <Presentation className={className} />;
  if (first === "mcp-app") return <AppWindow className={className} />;
  if (first === "chart") return <BarChart3 className={className} />;
  if (first === "code") {
    const badge = formatCodeLangBadge(codeLanguage);
    if (badge) {
      return (
        <span className="font-mono text-[10px] font-semibold leading-none tracking-tight">
          {badge}
        </span>
      );
    }
    return <Code2 className={className} />;
  }
  if (first === "html") return <FileCode2 className={className} />;
  if (first === "table") return <Table2 className={className} />;
  if (first === "image") return <Image className={className} />;
  if (first === "card_list") return <List className={className} />;
  return <FileText className={className} />;
}

export interface CanvasCardProps {
  item: CanvasItem;
  surface: "card" | "maximized";
  highlighted?: boolean;
  saved?: SavedCanvasArtifactRef;
  resaving?: boolean;
  index?: number;
  total?: number;
  onSave?: () => void;
  onResave?: () => void;
  onOpenArtifact?: (artifactId: string) => void;
  onMaximize?: () => void;
  onCloseMaximize?: () => void;
  onPrev?: () => void;
  onNext?: () => void;
}

export function CanvasCard({
  item,
  surface,
  highlighted = false,
  saved,
  resaving = false,
  index = 0,
  total = 1,
  onSave,
  onResave,
  onOpenArtifact,
  onMaximize,
  onCloseMaximize,
  onPrev,
  onNext,
}: CanvasCardProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const theme = useWorkbenchStore((s) => s.theme);
  const [exporting, setExporting] = useState(false);
  const kinds = item.blocks.map((b) => b.kind);
  const exportTitle = getExportTitle(item);
  const canExport = exportTitle !== null;
  const codeLanguage =
    item.blocks.length === 1 && item.blocks[0]?.kind === "code"
      ? (item.blocks[0].payload as Partial<CodeBlockPayload> | undefined)?.language
      : undefined;
  const isMax = surface === "maximized";
  const isStale = Boolean(saved && item.revision > saved.sourceRevision);

  useEffect(() => {
    if (highlighted && !isMax) {
      cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [highlighted, isMax]);

  return (
    <div
      ref={cardRef}
      data-canvas-item-id={item.id}
      className={cn(
        "flex flex-col overflow-hidden rounded-xl border border-border bg-card transition-shadow",
        isMax ? "h-full" : "h-[calc((100dvh-9rem)/2)] min-h-[360px]",
        highlighted && !isMax && "ring-2 ring-indigo-500/70 shadow-md",
      )}
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-muted/30 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <CanvasKindIcon
            kinds={kinds}
            codeLanguage={codeLanguage}
            className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
          />
          <h3 className="truncate text-xs font-semibold text-foreground">{item.title}</h3>
          {item.revision > 1 && (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              v{item.revision}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {isMax && total > 1 && (
            <div className="mr-1 flex items-center gap-0.5 rounded-md border border-border/70 bg-background px-1 py-0.5">
              <button
                type="button"
                onClick={onPrev}
                disabled={index <= 0}
                title="Previous item (←)"
                aria-label="Previous item"
                className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-35"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span className="px-1 font-mono text-[11px] text-muted-foreground">
                {index + 1}/{total}
              </span>
              <button
                type="button"
                onClick={onNext}
                disabled={index >= total - 1}
                title="Next item (→)"
                aria-label="Next item"
                className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:opacity-35"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <button
            type="button"
            disabled={!canExport || exporting}
            onClick={() => {
              setExporting(true);
              void exportCanvasItem(item, cardRef.current, theme).finally(() =>
                setExporting(false),
              );
            }}
            title={exportTitle ?? "Export not available for this card"}
            aria-label={exportTitle ?? "Export unavailable"}
            className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
          >
            <Download className="h-3.5 w-3.5" />
          </button>

          {saved && !isStale ? (
            <button
              type="button"
              onClick={() => onOpenArtifact?.(saved.artifactId)}
              title="Open saved artifact"
              aria-label="Saved"
              className="inline-flex h-6 w-6 items-center justify-center rounded text-emerald-600 transition hover:bg-emerald-500/10 dark:text-emerald-400"
            >
              <Check className="h-3.5 w-3.5" />
            </button>
          ) : saved && isStale ? (
            <button
              type="button"
              disabled={resaving}
              onClick={onResave}
              title="Save updated revision as a new version"
              aria-label="Re-save"
              className="inline-flex h-6 w-6 items-center justify-center rounded border border-amber-500/40 bg-amber-500/10 text-amber-700 transition hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-300"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", resaving && "animate-spin")} />
            </button>
          ) : (
            onSave && (
              <button
                type="button"
                onClick={onSave}
                title="Save as Artifact"
                aria-label={`Save ${item.title}`}
                className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
              >
                <Save className="h-3.5 w-3.5" />
              </button>
            )
          )}

          {isMax ? (
            <button
              type="button"
              onClick={onCloseMaximize}
              title="Restore grid (Esc)"
              aria-label="Restore grid view"
              className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
            >
              <Minimize2 className="h-3.5 w-3.5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={onMaximize}
              title="Maximize"
              aria-label={`Maximize ${item.title}`}
              className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className={cn("min-h-0 flex-1 overflow-auto p-3", isMax && "p-4")}>
        <BlockList
          blocks={item.blocks}
          surface={surface}
          mode="live"
          itemId={item.id}
          title={item.title}
        />
      </div>
    </div>
  );
}
