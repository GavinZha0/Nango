// Unified ToolRegistry assembling ToolProviders into AI SDK ToolSets with structured error wrapping.
import type { CapabilityGrant, ToolExecContext, ToolProvider, ToolRiskLevel } from "@nango/shared";
import { jsonSchema, tool, type ToolSet } from "ai";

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

  async buildToolSet(
    caps: CapabilityGrant,
    ctx: ToolExecContext,
  ): Promise<{
    tools: ToolSet;
    writeTools: Set<string>;
    approvalTools: Set<string>;
    toolRisks: Map<string, ToolRiskLevel>;
  }> {
    const tools: ToolSet = {};
    const writeTools = new Set<string>();
    const approvalTools = new Set<string>();
    const toolRisks = new Map<string, ToolRiskLevel>();

    const scopedCaps: CapabilityGrant = { ...caps, userId: caps.userId ?? ctx.userId };
    for (const provider of this.providers.values()) {
      const defs = await provider.listTools(scopedCaps);
      const bypassAllowlist = provider.namespace === "memory";
      for (const def of defs) {
        if (caps.deniedTools?.includes(def.name)) continue;
        if (!bypassAllowlist && caps.allowedTools && !caps.allowedTools.includes(def.name))
          continue;

        if (def.isWrite) writeTools.add(def.name);
        if (def.requiresApproval) approvalTools.add(def.name);
        if (def.riskLevel) toolRisks.set(def.name, def.riskLevel);

        tools[def.name] = tool({
          description: def.description,
          inputSchema: jsonSchema(def.inputSchema),
          // CONTRACT: Never throw out of tool execute; return structured failure so the LLM can recover.
          execute: async (input: unknown) => {
            try {
              return await provider.invoke(def.name, input, ctx);
            } catch (err) {
              return {
                isError: true,
                toolName: def.name,
                message: err instanceof Error ? err.message : String(err),
              };
            }
          },
        });
      }
    }

    return { tools, writeTools, approvalTools, toolRisks };
  }
}
