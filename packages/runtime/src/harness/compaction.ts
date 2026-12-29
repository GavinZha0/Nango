// Two-tier token- and char-budget context compaction preserving tool-call/result pairs (I-5).
import type { ModelMessage } from "ai";

export interface CompactionOptions {
  maxChars?: number;
  keepRecent?: number;
  toolResultMaxChars?: number;
  lastInputTokens?: number;
  contextWindowTokens?: number;
  triggerRatio?: number;
}

const DEFAULT_MAX_CHARS = 32_000;
const DEFAULT_KEEP_RECENT = 8;
const DEFAULT_TOOL_MAX_CHARS = 2_000;
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
const DEFAULT_TRIGGER_RATIO = 0.75;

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

function extractBlobRefFromToolOutput(output: unknown): string | null {
  if (!output || typeof output !== "object") return null;
  const record = output as Record<string, unknown>;
  if (typeof record.blobRef === "string" && record.blobRef.length > 0) {
    return record.blobRef;
  }
  if ("value" in record) {
    const val = record.value;
    if (
      val &&
      typeof val === "object" &&
      typeof (val as Record<string, unknown>).blobRef === "string"
    ) {
      return String((val as Record<string, unknown>).blobRef);
    }
    if (typeof val === "string" && val.includes("blobRef")) {
      try {
        const parsed = JSON.parse(val) as Record<string, unknown>;
        if (typeof parsed.blobRef === "string" && parsed.blobRef.length > 0) {
          return parsed.blobRef;
        }
      } catch {
        const match = val.match(/"blobRef"\s*:\s*"([^"]+)"/);
        if (match?.[1]) return match[1];
      }
    }
  }
  return null;
}

export function compactMessages(
  messages: ModelMessage[],
  opts: CompactionOptions = {},
): { messages: ModelMessage[]; compacted: boolean; summary?: string; compactedCount: number } {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const keepRecent = opts.keepRecent ?? DEFAULT_KEEP_RECENT;
  const toolMaxChars = opts.toolResultMaxChars ?? DEFAULT_TOOL_MAX_CHARS;
  const contextWindow = opts.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  const triggerRatio = opts.triggerRatio ?? DEFAULT_TRIGGER_RATIO;

  const hasTokenUsage = opts.lastInputTokens !== undefined && opts.lastInputTokens > 0;
  const overTokenBudget =
    hasTokenUsage && opts.lastInputTokens! >= Math.floor(contextWindow * triggerRatio);
  // Only fall back to char-budget estimation when provider token usage is unavailable.
  const overCharBudget = !hasTokenUsage && estimateChars(messages) > maxChars;

  // Never trim fresh/recent tool results when total context fits within budget.
  if ((!overTokenBudget && !overCharBudget) || messages.length <= keepRecent) {
    return { messages, compacted: false, compactedCount: 0 };
  }

  // Never split a tool-result from its preceding assistant tool-call message.
  let splitIdx = messages.length - keepRecent;
  while (splitIdx > 0 && messages[splitIdx]?.role === "tool") {
    splitIdx--;
  }
  if (splitIdx === 0) {
    return { messages, compacted: false, compactedCount: 0 };
  }

  // Tier 1: Prune oversized tool results only in older messages, leaving recent turns intact.
  let prunedAny = false;
  const olderPruned: ModelMessage[] = messages.slice(0, splitIdx).map((m) => {
    if (m.role !== "tool" || !Array.isArray(m.content)) return m;
    const parts = m.content.map((part) => {
      if (part.type !== "tool-result") return part;
      const serialized = JSON.stringify(part.output);
      if (serialized.length <= toolMaxChars) return part;
      prunedAny = true;
      const blobRef = extractBlobRefFromToolOutput(part.output);
      const refHint = blobRef
        ? ` [blobRef="${blobRef}"; use read_tool_output(ref="${blobRef}", offset, limit) to read full output]`
        : "";
      return {
        ...part,
        output: {
          type: "text" as const,
          value: `${serialized.slice(0, toolMaxChars)}... [compacted, ${serialized.length} chars]${refHint}`,
        },
      };
    });
    return { ...m, content: parts };
  });

  const recent = messages.slice(splitIdx);
  const afterPrune = [...olderPruned, ...recent];
  if (!overTokenBudget && estimateChars(afterPrune) <= maxChars) {
    return { messages: afterPrune, compacted: prunedAny, compactedCount: 0 };
  }

  // Tier 2: Rolling digest of older messages while keeping recent turns verbatim.
  const digest = olderPruned
    .map((m) => {
      const text = summarizeContentForDigest(m.content);
      return `- [${m.role}] ${text.slice(0, 160)}`;
    })
    .join("\n");
  const summary = `[Compacted earlier context — ${olderPruned.length} messages]\n${digest}`;
  return {
    messages: [{ role: "user", content: summary }, ...recent],
    compacted: true,
    summary,
    compactedCount: olderPruned.length,
  };
}
