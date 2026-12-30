// Cache-friendly prompt composition with ordered PromptBlocks, tool gating, and size caps.
import type {
  CapabilityGrant,
  DiscoveredExternalAgent,
  PromptBlock,
  PromptBlockSlot,
  WorkspaceSnapshot,
} from "@nango/shared";
import type { MemoryStore } from "../memory/store.js";
import type { ToolRegistry } from "../tools/registry.js";
import { formatCurrentTimeTurnLine } from "../tools/time.js";
import { describeStrategyPhase } from "./interaction-tools.js";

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

export interface PromptAssemblerDeps {
  getWorkspace: () => WorkspaceSnapshot;
  getExternalAgents: () => readonly DiscoveredExternalAgent[];
  getDisplayName: (userId: string) => string | undefined;
  getSessionTimezone: (sessionId: string) => string | null | undefined;
  buildAgentGrant: (agentId: string, userId: string) => CapabilityGrant;
  memoryStore: MemoryStore;
  tools: ToolRegistry;
}

export interface AgentPromptPreview extends ComposedPromptBlocks {
  agentId: string;
  strategy: string;
  phase: string;
  availablePhases: string[];
  mountedTools: string[];
}

export function createPromptAssembler(deps: PromptAssemblerDeps) {
  const composeBlocksForAgent = (
    agentId: string,
    composeOpts: {
      userId: string;
      sessionId?: string;
      mountedTools: ReadonlySet<string>;
      unattended?: boolean;
      timezone?: string | null;
      workspaceContext?: unknown;
      extraBlocks?: readonly PromptBlock[];
    },
  ): ComposedPromptBlocks => {
    const snap = deps.getWorkspace();
    const agent = snap.agents.get(agentId);
    const grant = deps.buildAgentGrant(agentId, composeOpts.userId);
    const blocks: PromptBlock[] = [];

    if (agent?.systemPrompt) {
      blocks.push({
        id: "agent.instructions",
        slot: "instructions",
        placement: "system",
        source: "agent",
        text: agent.systemPrompt,
      });
    }

    if (composeOpts.sessionId) {
      const memSnapshot = deps.memoryStore.getFrozenSnapshot(composeOpts.sessionId, {
        userId: composeOpts.userId,
        agentId,
        scope: agent?.memoryScope,
      });
      if (memSnapshot) {
        blocks.push({
          id: "memory.snapshot",
          slot: "memory",
          placement: "system",
          source: "memory",
          text: memSnapshot,
        });
      }
    } else {
      const userMem = deps.memoryStore.read("user", { userId: composeOpts.userId }).content.trim();
      const sharedMem = deps.memoryStore
        .read("memory", { userId: composeOpts.userId, agentId, scope: agent?.memoryScope })
        .content.trim();
      const memParts: string[] = [];
      if (userMem) memParts.push(`### User Profile (USER.md)\n${userMem}`);
      if (sharedMem) memParts.push(`### Shared Memory (MEMORY.md)\n${sharedMem}`);
      if (memParts.length > 0) {
        blocks.push({
          id: "memory.snapshot",
          slot: "memory",
          placement: "system",
          source: "memory",
          title: "Cross-Session Memory (Frozen Snapshot)",
          text: memParts.join("\n\n"),
        });
      }
    }

    blocks.push(...deps.tools.collectPromptBlocks(grant, composeOpts.mountedTools));

    if (composeOpts.mountedTools.size > 0) {
      blocks.push({
        id: "tool.error_policy",
        slot: "capabilities",
        placement: "system",
        source: "runtime",
        title: "Tool Error Handling",
        text: [
          "- When a tool returns an error, inspect `code`, `message`, and `hint` before acting; do not retry the exact same call with identical arguments.",
          "- `INTERRUPTED` means the tool's side-effect outcome is unknown — verify external state before deciding whether to retry.",
          "- `POLICY_DENIED` or `APPROVAL_DENIED` means the action is forbidden or rejected — do not try to work around the restriction; explain it to the user.",
        ].join("\n"),
      });
    }

    const catalogLines: string[] = [];
    for (const a of snap.agents.values()) {
      if (a.id === agentId) continue;
      const desc = a.description?.trim() ? ` — ${a.description.trim().slice(0, 160)}` : "";
      catalogLines.push(`- \`${a.id}\` (${a.name})${desc}`);
    }
    for (const ext of deps.getExternalAgents()) {
      const desc = ext.description?.trim() ? ` — ${ext.description.trim().slice(0, 160)}` : "";
      catalogLines.push(`- \`${ext.id}\` (${ext.name}, external)${desc}`);
    }
    if (catalogLines.length > 0) {
      blocks.push({
        id: "agents.catalog",
        slot: "delegation",
        placement: "system",
        source: "orchestration",
        title: "Available Agents",
        text: catalogLines.join("\n"),
        requiresTools: ["delegate"],
      });
    }
    blocks.push({
      id: "delegation.guide",
      slot: "delegation",
      placement: "system",
      source: "orchestration",
      title: "Delegation Guide",
      text: [
        "- Answer directly when delegation adds no specialist value.",
        "- Use `delegate(mode='sync')` when you need the specialist's result to continue and synthesize.",
        "- Use `delegate(mode='async')` for long-running background work where the user only needs a notification on completion.",
        "- Use `delegate_parallel` only for independent subtasks that do not depend on each other.",
      ].join("\n"),
      requiresTools: ["delegate"],
    });

    const userName = deps.getDisplayName(composeOpts.userId);
    if (userName) {
      blocks.push({
        id: "user.profile",
        slot: "user",
        placement: "system",
        source: "auth",
        text: `User's preferred name: ${userName}`,
      });
    }

    const sessionTz = composeOpts.unattended
      ? undefined
      : (composeOpts.timezone ??
        (composeOpts.sessionId ? deps.getSessionTimezone(composeOpts.sessionId) : undefined));
    blocks.push({
      id: "time.current",
      slot: "time",
      placement: "turn",
      source: "time",
      text: formatCurrentTimeTurnLine(sessionTz),
    });

    if (composeOpts.workspaceContext) {
      blocks.push({
        id: "workspace.context",
        slot: "workspace",
        placement: "turn",
        source: "workspace",
        title: "Active Workspace Context (read-only)",
        text: JSON.stringify(composeOpts.workspaceContext),
      });
    }

    if (composeOpts.extraBlocks?.length) {
      blocks.push(...composeOpts.extraBlocks);
    }

    return composePromptBlocks(blocks, composeOpts.mountedTools);
  };

  const previewAgentPrompt = async (
    agentId: string,
    userId: string,
    timezone?: string | null,
    phase?: string,
  ): Promise<AgentPromptPreview | null> => {
    const snap = deps.getWorkspace();
    const agent = snap.agents.get(agentId);
    if (!agent) return null;
    const grant = deps.buildAgentGrant(agentId, userId);
    const strategy =
      agent.strategy ??
      (agent.role === "supervisor" || agentId === "supervisor" ? "supervisor" : "react");
    const phaseSpec = describeStrategyPhase(strategy, phase, {
      unattended: false,
      deniedTools: agent.deniedTools,
    });
    const mounted = phaseSpec.includeProviderTools
      ? await deps.tools.resolveMountedToolNames(grant)
      : new Set<string>();
    for (const name of phaseSpec.strategyTools) {
      mounted.add(name);
    }
    if (phaseSpec.includeCoeditTools) {
      mounted.add("propose_page_edit");
      mounted.add("discard_page_edit");
    }
    const extraBlocks: PromptBlock[] = phaseSpec.extraSystemInstruction
      ? [
          {
            id: `strategy.${phaseSpec.phase}`,
            slot: "instructions",
            placement: "system",
            source: "orchestration",
            text: phaseSpec.extraSystemInstruction,
          },
        ]
      : [];
    const composed = composeBlocksForAgent(agentId, {
      userId,
      mountedTools: mounted,
      unattended: false,
      timezone,
      extraBlocks,
    });
    return {
      agentId,
      strategy,
      phase: phaseSpec.phase,
      availablePhases: [...phaseSpec.availablePhases],
      mountedTools: [...mounted].sort(),
      ...composed,
    };
  };

  return { composeBlocksForAgent, previewAgentPrompt };
}
