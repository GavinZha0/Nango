// Non-destructive UI co-editing ToolProvider (propose_page_edit, discard_page_edit).
import {
  toolError,
  type CapabilityGrant,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";
import { z } from "zod";

export type ClientToolInvoker = (req: {
  sessionId: string;
  taskId: string;
  name: string;
  args: unknown;
}) => Promise<unknown>;

const RESOURCE_TYPES = ["agent", "skill", "mcp", "kb"] as const;

const PROPOSE_PAGE_EDIT_SCHEMA = z.object({
  resourceType: z.enum(RESOURCE_TYPES),
  draftData: z.record(z.string(), z.unknown()),
});

const DISCARD_PAGE_EDIT_SCHEMA = z.object({
  resourceType: z.enum(RESOURCE_TYPES),
});

export class ClientToolProvider implements ToolProvider {
  readonly namespace = "client";
  private invoker: ClientToolInvoker | null = null;

  setInvoker(invoker: ClientToolInvoker): void {
    this.invoker = invoker;
  }

  async listTools(_caps: CapabilityGrant): Promise<ToolDefinition[]> {
    return [
      {
        name: "propose_page_edit",
        description:
          "Propose a draft edit to the currently open editor on the left panel. Never persists automatically; the user reviews the diff and clicks Save.",
        inputSchema: {
          type: "object",
          properties: {
            resourceType: { type: "string", enum: [...RESOURCE_TYPES] },
            draftData: { type: "object", additionalProperties: true },
          },
          required: ["resourceType", "draftData"],
        },
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "discard_page_edit",
        description: "Discard uncommitted AI draft edits on the active editor.",
        inputSchema: {
          type: "object",
          properties: {
            resourceType: { type: "string", enum: [...RESOURCE_TYPES] },
          },
          required: ["resourceType"],
        },
        isWrite: false,
        riskLevel: "low",
      },
    ];
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    if (!this.invoker) {
      return toolError("UNAVAILABLE", "Gateway unavailable");
    }
    if (toolName === "propose_page_edit") {
      const parsed = PROPOSE_PAGE_EDIT_SCHEMA.parse(args);
      return await this.invoker({
        sessionId: ctx.sessionId,
        taskId: ctx.taskId,
        name: "propose_page_edit",
        args: parsed,
      });
    }
    if (toolName === "discard_page_edit") {
      const parsed = DISCARD_PAGE_EDIT_SCHEMA.parse(args);
      return await this.invoker({
        sessionId: ctx.sessionId,
        taskId: ctx.taskId,
        name: "discard_page_edit",
        args: parsed,
      });
    }
    return toolError("NOT_FOUND", `Unknown client tool: ${toolName}`);
  }
}
