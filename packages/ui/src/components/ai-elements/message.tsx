import { isValidElement, memo, useRef, useState, type ComponentProps } from "react";
import type { TokenUsage } from "@nango/shared";
import { Check, Copy, Download, FileText, Maximize2, RotateCcw, X } from "lucide-react";
import { createMermaidPlugin } from "@streamdown/mermaid";
import {
  Streamdown,
  extractTableDataFromElement,
  tableDataToCSV,
  tableDataToMarkdown,
  type LinkSafetyConfig,
} from "streamdown";
import { cn } from "../../lib/cn";

export interface MessageProps extends ComponentProps<"div"> {
  from: "user" | "assistant" | "system";
}

export function Message({ from, className, children, ...props }: MessageProps) {
  return (
    <div
      data-role={from}
      className={cn("group flex w-full flex-col items-start gap-1", className)}
      {...props}
    >
      {children}
    </div>
  );
}

export function MessageContent({
  from,
  className,
  children,
  ...props
}: ComponentProps<"div"> & { from?: "user" | "assistant" | "system" }) {
  return (
    <div
      className={cn(
        "text-sm",
        from === "user"
          ? "max-w-[90%] whitespace-pre-wrap rounded-md bg-indigo-600 px-2.5 py-1.5 leading-snug text-white"
          : "w-full px-0.5 py-1 leading-relaxed text-foreground",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

function CompactMarkdownTable({ children, className, ...props }: ComponentProps<"table">) {
  const tableRef = useRef<HTMLTableElement | null>(null);
  const [copied, setCopied] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  async function handleCopyMarkdown() {
    if (!tableRef.current) return;
    const md = tableDataToMarkdown(extractTableDataFromElement(tableRef.current));
    if (!md) return;
    await navigator.clipboard.writeText(md).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  function handleDownloadCsv() {
    if (!tableRef.current) return;
    const csv = tableDataToCSV(extractTableDataFromElement(tableRef.current));
    if (!csv) return;
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "table.csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  const actions = (
    <div className="flex h-6 items-center justify-end gap-0.5 border-b border-border/70 bg-muted/40 px-1.5">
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
        title="Download CSV"
        aria-label="Download CSV"
        className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
      >
        <Download className="h-3 w-3" />
      </button>
      <button
        type="button"
        onClick={() => setFullscreen((v) => !v)}
        title={fullscreen ? "Close fullscreen" : "Fullscreen"}
        aria-label={fullscreen ? "Close fullscreen" : "Fullscreen"}
        className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
      >
        {fullscreen ? <X className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
      </button>
    </div>
  );

  return (
    <>
      <div className="my-2 overflow-hidden rounded-lg border border-border">
        {actions}
        <div className="max-h-72 overflow-auto">
          <table
            ref={tableRef}
            className={cn("!my-0 w-full border-collapse text-xs", className)}
            {...props}
          >
            {children}
          </table>
        </div>
      </div>

      {fullscreen && (
        <div
          onClick={() => setFullscreen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[85vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl"
          >
            {actions}
            <div className="flex-1 overflow-auto p-3">
              <table className={cn("!my-0 w-full border-collapse text-xs", className)} {...props}>
                {children}
              </table>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

const CODE_EXT_MAP: Record<string, string> = {
  javascript: "js",
  typescript: "ts",
  python: "py",
  bash: "sh",
  shell: "sh",
  markdown: "md",
  yaml: "yaml",
  yml: "yml",
  json: "json",
  sql: "sql",
  html: "html",
  css: "css",
};

function CompactCodeBlock({ children, className, ...props }: ComponentProps<"pre">) {
  const preRef = useRef<HTMLPreElement | null>(null);
  const [copied, setCopied] = useState(false);

  const codeClass = isValidElement<{ className?: string }>(children)
    ? (children.props.className ?? "")
    : "";
  const langMatch = /language-([^\s]+)/.exec(codeClass);
  const language = langMatch?.[1] ?? "";

  async function handleCopy() {
    const text = preRef.current?.textContent ?? "";
    if (!text) return;
    await navigator.clipboard.writeText(text).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  function handleDownload() {
    const text = preRef.current?.textContent ?? "";
    if (!text) return;
    const ext = CODE_EXT_MAP[language.toLowerCase()] ?? (language || "txt");
    const blob = new Blob([text], { type: "text/plain;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `snippet.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="my-2 overflow-hidden rounded-lg border border-border">
      <div className="flex h-6 items-center justify-between border-b border-border/70 bg-muted/40 px-2">
        <span className="font-mono text-[10px] text-muted-foreground">{language || "code"}</span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => void handleCopy()}
            title="Copy code"
            aria-label="Copy code"
            className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
          </button>
          <button
            type="button"
            onClick={handleDownload}
            title="Download code"
            aria-label="Download code"
            className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            <Download className="h-3 w-3" />
          </button>
        </div>
      </div>
      <pre
        ref={preRef}
        className={cn(
          "!m-0 max-h-96 overflow-auto bg-background/80 p-2.5 font-mono text-xs leading-relaxed",
          className,
        )}
        {...props}
      >
        {children}
      </pre>
    </div>
  );
}

function CompactCode({ children, className, ...props }: ComponentProps<"code">) {
  return (
    <code className={className} {...props}>
      {children}
    </code>
  );
}

const STREAMDOWN_COMPONENTS = {
  table: CompactMarkdownTable,
  pre: CompactCodeBlock,
  code: CompactCode,
};

// SECURITY: Strict Mermaid securityLevel blocks embedded HTML/click handlers in diagrams.
const STREAMDOWN_PLUGINS = {
  mermaid: createMermaidPlugin({
    config: { securityLevel: "strict" },
  }),
};

export const MessageResponse = memo(function MessageResponse({
  children,
  isStreaming = false,
  linkSafety,
  className,
}: {
  children: string;
  isStreaming?: boolean;
  linkSafety?: LinkSafetyConfig;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "nango-markdown break-words text-sm leading-relaxed [&_:not(pre)>code]:rounded [&_:not(pre)>code]:bg-muted [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-[12px] [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p:not(:last-child)]:mb-2 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_table]:w-full [&_table]:border-collapse [&_table]:text-xs [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-border [&_th]:bg-muted/60 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5",
        className,
      )}
    >
      <Streamdown
        isAnimating={isStreaming}
        linkSafety={linkSafety}
        components={STREAMDOWN_COMPONENTS}
        plugins={STREAMDOWN_PLUGINS}
        controls={{
          code: false,
          table: false,
          mermaid: { fullscreen: true, copy: true, download: true, panZoom: true },
        }}
      >
        {children}
      </Streamdown>
    </div>
  );
});

const ATTACHMENT_BLOCK_RE = /<attachment name="([^"]+)">[\s\S]*?<\/attachment>\s*/g;

export function CollapsibleUserMessage({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);

  const attachedNames: string[] = [];
  const visibleText = text
    .replace(ATTACHMENT_BLOCK_RE, (_match, name: string) => {
      attachedNames.push(name);
      return "";
    })
    .trim();

  const isLong = visibleText.split("\n").length > 3 || visibleText.length > 220;

  return (
    <div className="space-y-1.5">
      {attachedNames.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {attachedNames.map((name, idx) => (
            <span
              key={`${name}_${idx}`}
              className="inline-flex items-center gap-1 rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px] text-white/95"
            >
              <FileText className="h-2.5 w-2.5 shrink-0" />
              <span className="max-w-40 truncate">{name}</span>
            </span>
          ))}
        </div>
      )}
      {visibleText &&
        (isLong ? (
          <div onClick={() => setExpanded((v) => !v)} className="cursor-pointer">
            <div className={cn(!expanded && "line-clamp-3")}>{visibleText}</div>
            <div className="mt-1 text-[10px] text-white/75">
              {expanded ? "Click to collapse" : "Click to expand"}
            </div>
          </div>
        ) : (
          <div>{visibleText}</div>
        ))}
    </div>
  );
}

function formatTokenCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function MessageActions({
  text,
  usage,
  onRegenerate,
  className,
}: {
  text: string;
  usage?: TokenUsage;
  onRegenerate?: () => void;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    await navigator.clipboard.writeText(text).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div
      className={cn(
        "flex w-full items-center gap-1 text-[11px] text-muted-foreground opacity-0 transition group-hover:opacity-100",
        usage && "opacity-100",
        className,
      )}
    >
      <button
        type="button"
        onClick={() => void handleCopy()}
        title="Copy message"
        aria-label="Copy message"
        className="flex items-center gap-1 rounded px-1.5 py-0.5 transition hover:bg-accent hover:text-foreground"
      >
        {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
        <span>{copied ? "Copied" : "Copy"}</span>
      </button>
      {onRegenerate && (
        <button
          type="button"
          onClick={onRegenerate}
          title="Regenerate response"
          aria-label="Regenerate response"
          className="flex items-center gap-1 rounded px-1.5 py-0.5 transition hover:bg-accent hover:text-foreground"
        >
          <RotateCcw className="h-3 w-3" />
          <span>Regenerate</span>
        </button>
      )}
      {usage && usage.totalTokens > 0 && (
        <span
          title={`Input: ${usage.inputTokens.toLocaleString()} · Output: ${usage.outputTokens.toLocaleString()} · Total: ${usage.totalTokens.toLocaleString()} tokens`}
          className="ml-auto font-mono text-[10px] tabular-nums text-muted-foreground/80"
        >
          ↑{formatTokenCount(usage.inputTokens)} · ↓{formatTokenCount(usage.outputTokens)}
        </span>
      )}
    </div>
  );
}
