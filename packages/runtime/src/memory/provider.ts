// Built-in Memory ToolProvider: single `memory` tool (add / replace / remove / read) with hard budgets.
import {
  NangoError,
  type CapabilityGrant,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";
import type { MemoryScope, MemoryStore, MemoryTarget } from "./store.js";

export interface MemoryToolProviderOptions {
  store: MemoryStore;
  getAgentMemoryScope?: (agentId: string) => MemoryScope | undefined;
}

export class MemoryToolProvider implements ToolProvider {
  readonly namespace = "memory";
  private readonly opts: MemoryToolProviderOptions;

  constructor(opts: MemoryToolProviderOptions) {
    this.opts = opts;
  }

  async listTools(caps: CapabilityGrant): Promise<ToolDefinition[]> {
    if (caps.deniedTools?.includes("memory")) return [];
    if (caps.allowedTools && !caps.allowedTools.includes("memory")) return [];
    return [
      {
        name: "memory",
        description:
          "Read or update persistent cross-session Markdown memory: target='user' for personal preferences/profile (USER.md, max 2000 chars) or target='memory' for durable workspace/agent lessons and patterns (MEMORY.md, max 4000 chars). Writes persist immediately for future sessions without mutating the current session's frozen system prompt. Never store secrets or transient tool errors.",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["add", "replace", "remove", "read"],
              description: "Memory operation to perform",
            },
            target: {
              type: "string",
              enum: ["user", "memory"],
              description: "user = personal USER.md; memory = shared/agent MEMORY.md",
            },
            content: {
              type: "string",
              description: "Concise entry text to add (required for action='add')",
            },
            old_text: {
              type: "string",
              description: "Unique substring to match (required for action='replace' or 'remove')",
            },
            new_content: {
              type: "string",
              description: "Replacement text (required for action='replace')",
            },
          },
          required: ["action", "target"],
        },
        isWrite: false,
        requiresApproval: false,
        riskLevel: "low",
      },
    ];
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    if (toolName !== "memory") {
      throw new NangoError("NOT_FOUND", `Unknown memory tool: '${toolName}'`);
    }
    const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    const action = String(input.action ?? "");
    const target: MemoryTarget = input.target === "user" ? "user" : "memory";
    const memCtx = {
      userId: ctx.userId,
      agentId: ctx.agentId,
      scope: this.opts.getAgentMemoryScope?.(ctx.agentId),
    };

    if (action === "read") {
      return this.opts.store.read(target, memCtx);
    }
    if (action === "add") {
      return this.opts.store.add(target, String(input.content ?? ""), memCtx);
    }
    if (action === "replace") {
      return this.opts.store.replace(
        target,
        String(input.old_text ?? ""),
        String(input.new_content ?? ""),
        memCtx,
      );
    }
    if (action === "remove") {
      return this.opts.store.remove(target, String(input.old_text ?? ""), memCtx);
    }
    throw new NangoError("INVALID_STATE", `Unsupported memory action: '${action}'`);
  }
}
