// Unified ToolRegistry assembling ToolProviders into AI SDK ToolSets with structured error wrapping.
import {
  isToolOutcome,
  toToolError,
  toToolModelOutput,
  toolOk,
  type CapabilityGrant,
  type PromptBlock,
  type ToolExecContext,
  type ToolProvider,
  type ToolRiskLevel,
} from "@nango/shared";
import { jsonSchema, tool, type ToolSet } from "ai";

const BYPASS_ALLOWLIST_NAMESPACES: ReadonlySet<string> = new Set([
  "memory",
  "output",
  "time",
  "client",
  "canvas",
]);

export class ToolRegistry {
  private readonly providers = new Map<string, ToolProvider>();

  register(provider: ToolProvider): void {
    this.providers.set(provider.namespace, provider);
  }

  unregister(namespace: string): void {
    this.providers.delete(namespace);
  }

  listNamespaces(): string[] {
    return [...this.providers.keys()];
  }

  listProviders(): ToolProvider[] {
    return [...this.providers.values()];
  }

  async buildToolSet(
    caps: CapabilityGrant,
    ctx: ToolExecContext,
  ): Promise<{
    tools: ToolSet;
    writeTools: Set<string>;
    toolRisks: Map<string, ToolRiskLevel>;
    untrustedTools: Set<string>;
  }> {
    const tools: ToolSet = {};
    const writeTools = new Set<string>();
    const toolRisks = new Map<string, ToolRiskLevel>();
    const untrustedTools = new Set<string>();

    const scopedCaps: CapabilityGrant = { ...caps, userId: caps.userId ?? ctx.userId };
    for (const provider of this.providers.values()) {
      const defs = await provider.listTools(scopedCaps);
      const bypassAllowlist = BYPASS_ALLOWLIST_NAMESPACES.has(provider.namespace);
      for (const def of defs) {
        if (caps.deniedTools?.includes(def.name)) continue;
        if (!bypassAllowlist && caps.allowedTools && !caps.allowedTools.includes(def.name))
          continue;

        if (def.isWrite) writeTools.add(def.name);
        if (def.riskLevel) toolRisks.set(def.name, def.riskLevel);
        if (def.untrustedOutput) untrustedTools.add(def.name);

        tools[def.name] = tool({
          description: def.description,
          inputSchema: jsonSchema(def.inputSchema),
          toModelOutput: ({ output }) => toToolModelOutput(output),
          // CONTRACT: Never throw out of tool execute; normalize into unified ToolOutcome.
          execute: async (input: unknown, opts?: { toolCallId?: string }) => {
            try {
              const execCtx = opts?.toolCallId ? { ...ctx, toolCallId: opts.toolCallId } : ctx;
              const raw = await provider.invoke(def.name, input, execCtx);
              return isToolOutcome(raw) ? raw : toolOk(raw);
            } catch (err) {
              return { ok: false as const, error: toToolError(err) };
            }
          },
        });
      }
    }

    return { tools, writeTools, toolRisks, untrustedTools };
  }

  async resolveMountedToolNames(caps: CapabilityGrant): Promise<Set<string>> {
    const mounted = new Set<string>();
    for (const provider of this.providers.values()) {
      const defs = await provider.listTools(caps);
      const bypassAllowlist = BYPASS_ALLOWLIST_NAMESPACES.has(provider.namespace);
      for (const def of defs) {
        if (caps.deniedTools?.includes(def.name)) continue;
        if (!bypassAllowlist && caps.allowedTools && !caps.allowedTools.includes(def.name))
          continue;
        mounted.add(def.name);
      }
    }
    return mounted;
  }

  collectPromptBlocks(caps: CapabilityGrant, mountedTools: ReadonlySet<string>): PromptBlock[] {
    const blocks: PromptBlock[] = [];
    for (const provider of this.providers.values()) {
      if (!provider.promptBlocks) continue;
      for (const b of provider.promptBlocks(caps, mountedTools)) {
        blocks.push({ ...b, source: b.source ?? provider.namespace });
      }
    }
    return blocks;
  }
}
