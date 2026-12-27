// Two-tier context compaction: oversized tool output truncation + rolling summary.
import type { ModelMessage } from "ai";

export interface CompactionOptions {
  maxChars?: number;
  keepRecent?: number;
  toolResultMaxChars?: number;
}

const DEFAULT_MAX_CHARS = 32_000;
const DEFAULT_KEEP_RECENT = 8;
const DEFAULT_TOOL_MAX_CHARS = 2_000;

function estimateContentChars(content: ModelMessage["content"]): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return JSON.stringify(content).length;
  let total = 0;
  for (const part of content) {
    if (
      part &&
      typeof part === "object" &&
      "type" in part &&
      (part.type === "file" || part.type === "image")
    ) {
      total += 1_000;
    } else {
      total += JSON.stringify(part).length;
    }
  }
  return total;
}

function summarizeContentForDigest(content: ModelMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content);
  return content
    .map((part) => {
      if (part && typeof part === "object" && "type" in part) {
        if (part.type === "file" || part.type === "image") return "[image]";
        if (part.type === "text" && "text" in part) return String(part.text);
      }
      return JSON.stringify(part);
    })
    .join(" ");
}

export function estimateChars(messages: ModelMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateContentChars(m.content), 0);
}

export function compactMessages(
  messages: ModelMessage[],
  opts: CompactionOptions = {},
): { messages: ModelMessage[]; compacted: boolean; summary?: string; compactedCount: number } {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const keepRecent = opts.keepRecent ?? DEFAULT_KEEP_RECENT;
  const toolMaxChars = opts.toolResultMaxChars ?? DEFAULT_TOOL_MAX_CHARS;

  let compacted = false;
  const trimmed: ModelMessage[] = messages.map((m) => {
    if (m.role !== "tool" || !Array.isArray(m.content)) return m;
    const parts = m.content.map((part) => {
      if (part.type !== "tool-result") return part;
      const serialized = JSON.stringify(part.output);
      if (serialized.length <= toolMaxChars) return part;
      compacted = true;
      return {
        ...part,
        output: {
          type: "text" as const,
          value: `${serialized.slice(0, toolMaxChars)}... [compacted, ${serialized.length} chars; full output in BlobStore]`,
        },
      };
    });
    return { ...m, content: parts };
  });

  if (estimateChars(trimmed) <= maxChars || trimmed.length <= keepRecent) {
    return { messages: trimmed, compacted, compactedCount: 0 };
  }

  let splitIdx = trimmed.length - keepRecent;
  while (splitIdx > 0 && trimmed[splitIdx]?.role === "tool") {
    splitIdx--;
  }
  if (splitIdx === 0) {
    return { messages: trimmed, compacted, compactedCount: 0 };
  }

  const older = trimmed.slice(0, splitIdx);
  const recent = trimmed.slice(splitIdx);
  const digest = older
    .map((m) => {
      const text = summarizeContentForDigest(m.content);
      return `- [${m.role}] ${text.slice(0, 160)}`;
    })
    .join("\n");
  const summary = `[Compacted earlier context — ${older.length} messages]\n${digest}`;
  return {
    messages: [{ role: "user", content: summary }, ...recent],
    compacted: true,
    summary,
    compactedCount: older.length,
  };
}
