import { memo, useState, type ComponentProps } from "react";
import { Check, Copy } from "lucide-react";
import { Streamdown } from "streamdown";
import { cn } from "../../lib/cn";

export interface MessageProps extends ComponentProps<"div"> {
  from: "user" | "assistant" | "system";
}

export function Message({ from, className, children, ...props }: MessageProps) {
  return (
    <div
      data-role={from}
      className={cn(
        "group flex w-full flex-col gap-1",
        from === "user" ? "items-end" : "items-start",
        className,
      )}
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
        "max-w-[90%] rounded-xl px-3.5 py-2.5 text-sm leading-relaxed",
        from === "user"
          ? "whitespace-pre-wrap bg-indigo-600 text-white"
          : "border border-border bg-card text-card-foreground",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

export const MessageResponse = memo(function MessageResponse({
  children,
  isStreaming = false,
  className,
}: {
  children: string;
  isStreaming?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "nango-markdown break-words text-sm leading-relaxed [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[12px] [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p:not(:last-child)]:mb-2 [&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-border [&_pre]:bg-background/80 [&_pre]:p-2.5 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_table]:my-2 [&_table]:w-full [&_table]:border-collapse [&_table]:text-xs [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-border [&_th]:bg-muted/60 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5",
        className,
      )}
    >
      <Streamdown isAnimating={isStreaming}>{children}</Streamdown>
    </div>
  );
});

export function MessageCopyButton({ text, className }: { text: string; className?: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    await navigator.clipboard.writeText(text).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      title="Copy message"
      aria-label="Copy message"
      className={cn(
        "flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground opacity-0 transition hover:bg-accent hover:text-foreground group-hover:opacity-100",
        className,
      )}
    >
      {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
  );
}
