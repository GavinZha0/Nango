// Two-tier token- and char-budget context compaction preserving tool-call/result pairs.
import type { ModelMessage } from "ai";

export interface CompactionOptions {
  maxChars?: number;
  keepRecent?: number;
  toolResultMaxChars?: number;
  lastInputTokens?: number;
  measuredMessageCount?: number;
  eventIds?: ReadonlyArray<string | null>;
  contextWindowTokens?: number;
  triggerRatio?: number;
}

const DEFAULT_KEEP_RECENT = 8;
const DEFAULT_TOOL_MAX_CHARS = 2_000;
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
const DEFAULT_TRIGGER_RATIO = 0.75;
const FALLBACK_CHARS_PER_TOKEN = 1.5;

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
  const val = (output as { value?: unknown }).value;
  if (
    val &&
    typeof val === "object" &&
    (val as { truncated?: unknown }).truncated === true &&
    typeof (val as { blobRef?: unknown }).blobRef === "string"
  ) {
    return (val as { blobRef: string }).blobRef;
  }
  return null;
}

export function compactMessages(
  messages: ModelMessage[],
  opts: CompactionOptions = {},
): { messages: ModelMessage[]; compacted: boolean; summary?: string; compactedCount: number } {
  const keepRecent = opts.keepRecent ?? DEFAULT_KEEP_RECENT;
  const toolMaxChars = opts.toolResultMaxChars ?? DEFAULT_TOOL_MAX_CHARS;
  const contextWindow = opts.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  const triggerRatio = opts.triggerRatio ?? DEFAULT_TRIGGER_RATIO;
  // Derive fallback char budget from the model context window so step 1 (before usage is known)
  // never compacts prematurely on a fixed small threshold.
  const maxChars =
    opts.maxChars ?? Math.floor(contextWindow * triggerRatio * FALLBACK_CHARS_PER_TOKEN);

  const tokenThreshold = Math.floor(contextWindow * triggerRatio);
  const hasTokenUsage = opts.lastInputTokens !== undefined && opts.lastInputTokens > 0;
  let effectiveTokens = 0;
  if (hasTokenUsage) {
    const measuredCount =
      opts.measuredMessageCount !== undefined
        ? Math.min(Math.max(0, opts.measuredMessageCount), messages.length)
        : messages.length;
    const addedChars =
      measuredCount < messages.length ? estimateChars(messages.slice(measuredCount)) : 0;
    effectiveTokens = opts.lastInputTokens! + Math.ceil(addedChars / FALLBACK_CHARS_PER_TOKEN);
  }
  const overTokenBudget = hasTokenUsage && effectiveTokens >= tokenThreshold;
  // Only fall back to char-budget estimation when provider token usage is unavailable.
  const overCharBudget = !hasTokenUsage && estimateChars(messages) > maxChars;

  // Never trim fresh/recent tool results when total context fits within budget.
  if ((!overTokenBudget && !overCharBudget) || messages.length <= keepRecent) {
    return { messages, compacted: false, compactedCount: 0 };
  }

  let splitIdx = messages.length - keepRecent;
  const eventIds = opts.eventIds;
  let moved = true;
  while (moved && splitIdx > 0) {
    moved = false;
    // Never split a tool-result from its preceding assistant tool-call message.
    while (splitIdx > 0 && messages[splitIdx]?.role === "tool") {
      splitIdx--;
      moved = true;
    }
    // Never split inside a multi-message persisted event so advancing compactedBeforeEventId
    // cannot drop kept messages on reload.
    if (eventIds && splitIdx > 0 && splitIdx < eventIds.length) {
      const keptId = eventIds[splitIdx];
      if (keptId && eventIds[splitIdx - 1] === keptId) {
        while (splitIdx > 0 && eventIds[splitIdx - 1] === keptId) {
          splitIdx--;
        }
        moved = true;
      }
    }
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
