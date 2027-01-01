import { useState } from "react";
import { Check, Copy, Download } from "lucide-react";
import { cn } from "../../lib/cn";

const CODE_EXT_MAP: Record<string, string> = {
  javascript: "js",
  js: "js",
  typescript: "ts",
  ts: "ts",
  tsx: "tsx",
  jsx: "jsx",
  python: "py",
  py: "py",
  bash: "sh",
  shell: "sh",
  sh: "sh",
  markdown: "md",
  yaml: "yaml",
  yml: "yml",
  json: "json",
  sql: "sql",
  html: "html",
  css: "css",
};

export interface CodeViewProps {
  code: string;
  language?: string;
  filename?: string;
  maxHeightClass?: string;
  className?: string;
}

export function CodeView({
  code,
  language = "text",
  filename,
  maxHeightClass = "max-h-96",
  className,
}: CodeViewProps) {
  const [copied, setCopied] = useState(false);
  const lines = code.split("\n");

  async function handleCopy() {
    if (!code) return;
    await navigator.clipboard.writeText(code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  function handleDownload() {
    const ext = CODE_EXT_MAP[language.toLowerCase()] ?? (language || "txt");
    const blob = new Blob([code], { type: "text/plain;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename ?? `snippet.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  return (
    <div className={cn("overflow-hidden rounded-lg border border-border bg-background", className)}>
      <div className="flex h-7 items-center justify-between border-b border-border/70 bg-muted/40 px-2.5">
        <div className="flex min-w-0 items-center gap-2 font-mono text-[11px] text-muted-foreground">
          {filename && <span className="truncate font-medium text-foreground">{filename}</span>}
          <span className="shrink-0">{language}</span>
        </div>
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
      <div
        className={cn(
          "overflow-auto bg-background/80 p-2.5 font-mono text-xs leading-relaxed",
          maxHeightClass,
        )}
      >
        <table className="w-full border-collapse">
          <tbody>
            {lines.map((line, idx) => (
              <tr key={idx}>
                <td className="w-8 select-none pr-3 text-right align-top text-[11px] text-muted-foreground/50">
                  {idx + 1}
                </td>
                <td className="whitespace-pre text-foreground">{line || " "}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
