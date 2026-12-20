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

export function estimateChars(messages: ModelMessage[]): number {
  return messages.reduce((sum, m) => sum + JSON.stringify(m.content).length, 0);
}

export function compactMessages(
  messages: ModelMessage[],
  opts: CompactionOptions = {},
): { messages: ModelMessage[]; compacted: boolean; summary?: string } {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const keepRecent = opts.keepRecent ?? DEFAULT_KEEP_RECENT;
  const toolMaxChars = opts.toolResultMaxChars ?? DEFAULT_TOOL_MAX_CHARS;

  let compacted = false;
  // Tier 1: trim oversized inline tool results (full payload already lives in BlobStore).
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
    return { messages: trimmed, compacted };
  }

  // Tier 2: fold older messages into a concise rolling summary while preserving recent turns.
  // Align split boundary so we never orphan a leading 'tool' message from its 'assistant' tool-call.
  let splitIdx = trimmed.length - keepRecent;
  while (splitIdx > 0 && trimmed[splitIdx]?.role === "tool") {
    splitIdx--;
  }
  if (splitIdx === 0) {
    return { messages: trimmed, compacted };
  }
  const older = trimmed.slice(0, splitIdx);
  const recent = trimmed.slice(splitIdx);
  const digest = older
    .map((m) => {
      const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      return `- [${m.role}] ${text.slice(0, 160)}`;
    })
    .join("\n");
  const summary = `[Compacted earlier context — ${older.length} messages]\n${digest}`;
  const summaryMsg: ModelMessage = { role: "user", content: summary };
  return { messages: [summaryMsg, ...recent], compacted: true, summary };
}
