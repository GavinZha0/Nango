// Cache-friendly prompt composition with ordered PromptBlocks, tool gating, and size caps.
import type { PromptBlock, PromptBlockSlot } from "@nango/shared";

export interface ComposePromptInput {
  // Stable across turns (hits provider prompt cache): agent prompt, frozen memory, catalogs, user name, handoff.
  staticParts: Array<string | undefined | null>;
  // Dynamic per-turn observations (workspace editor context, compaction digest) injected as turn messages, NOT system.
  turnParts?: Array<string | undefined | null>;
}

export interface ComposedPrompt {
  system?: string;
  turnContext?: string;
}

export interface ComposedBlockRecord {
  id: string;
  slot: PromptBlockSlot;
  placement: "system" | "turn";
  source: string;
  title?: string;
  chars: number;
  tokenEstimate: number;
  truncated: boolean;
  text: string;
}

export interface ComposedPromptBlocks extends ComposedPrompt {
  blocks: ComposedBlockRecord[];
  totalChars: number;
  totalTokenEstimate: number;
}

const DEFAULT_CATALOG_MAX_CHARS = 4_000;

const SYSTEM_SLOT_ORDER: Record<PromptBlockSlot, number> = {
  instructions: 10,
  memory: 20,
  capabilities: 30,
  delegation: 40,
  user: 50,
  handoff: 60,
  time: 90,
  workspace: 91,
  compaction: 92,
  outcomes: 93,
};

const TURN_SLOT_ORDER: Record<PromptBlockSlot, number> = {
  time: 10,
  workspace: 20,
  compaction: 30,
  outcomes: 40,
  instructions: 90,
  memory: 91,
  capabilities: 92,
  delegation: 93,
  user: 94,
  handoff: 95,
};

function passesToolGate(block: PromptBlock, mountedTools?: ReadonlySet<string>): boolean {
  if (!mountedTools) return true;
  if (block.requiresTools && block.requiresTools.length > 0) {
    if (!block.requiresTools.some((t) => mountedTools.has(t))) return false;
  }
  if (block.requiresAllTools && block.requiresAllTools.length > 0) {
    if (!block.requiresAllTools.every((t) => mountedTools.has(t))) return false;
  }
  return true;
}

function applyBlockCap(block: PromptBlock): { body: string; truncated: boolean } {
  const trimmed = block.text.trim();
  const cap =
    block.maxChars ??
    (block.slot === "capabilities" || block.slot === "delegation"
      ? DEFAULT_CATALOG_MAX_CHARS
      : undefined);
  if (!cap || trimmed.length <= cap) {
    return { body: trimmed, truncated: false };
  }
  const suffix = block.overflowHint
    ? `\n... (truncated — ${block.overflowHint})`
    : "\n... (truncated)";
  const cut = Math.max(0, cap - suffix.length);
  return { body: `${trimmed.slice(0, cut).trimEnd()}${suffix}`, truncated: true };
}

export function composePromptBlocks(
  blocks: readonly PromptBlock[],
  mountedTools?: ReadonlySet<string>,
): ComposedPromptBlocks {
  const gated = blocks
    .map((block, index) => ({ block, index }))
    .filter(({ block }) => block.text.trim().length > 0 && passesToolGate(block, mountedTools));

  const systemEntries = gated
    .filter(({ block }) => block.placement === "system")
    .sort(
      (a, b) =>
        SYSTEM_SLOT_ORDER[a.block.slot] - SYSTEM_SLOT_ORDER[b.block.slot] || a.index - b.index,
    );

  const turnEntries = gated
    .filter(({ block }) => block.placement === "turn")
    .sort(
      (a, b) => TURN_SLOT_ORDER[a.block.slot] - TURN_SLOT_ORDER[b.block.slot] || a.index - b.index,
    );

  const records: ComposedBlockRecord[] = [];
  const renderEntry = (block: PromptBlock): string => {
    const { body, truncated } = applyBlockCap(block);
    const rendered = block.title ? `## ${block.title}\n${body}` : body;
    const chars = rendered.length;
    records.push({
      id: block.id,
      slot: block.slot,
      placement: block.placement,
      source: block.source ?? block.slot,
      ...(block.title ? { title: block.title } : {}),
      chars,
      tokenEstimate: Math.ceil(chars / 3),
      truncated,
      text: rendered,
    });
    return rendered;
  };

  const systemTexts = systemEntries.map(({ block }) => renderEntry(block));
  const turnTexts = turnEntries.map(({ block }) => renderEntry(block));

  const system = systemTexts.length > 0 ? systemTexts.join("\n\n") : undefined;
  const turnContext = turnTexts.length > 0 ? turnTexts.join("\n\n") : undefined;
  const totalChars = (system?.length ?? 0) + (turnContext?.length ?? 0);

  return {
    ...(system ? { system } : {}),
    ...(turnContext ? { turnContext } : {}),
    blocks: records,
    totalChars,
    totalTokenEstimate: Math.ceil(totalChars / 3),
  };
}

export function composePrompt(input: ComposePromptInput): ComposedPrompt {
  const stable = input.staticParts
    .map((p) => (typeof p === "string" ? p.trim() : ""))
    .filter((p) => p.length > 0);
  const dynamic = (input.turnParts ?? [])
    .map((p) => (typeof p === "string" ? p.trim() : ""))
    .filter((p) => p.length > 0);

  return {
    ...(stable.length > 0 ? { system: stable.join("\n\n") } : {}),
    ...(dynamic.length > 0 ? { turnContext: dynamic.join("\n\n") } : {}),
  };
}
