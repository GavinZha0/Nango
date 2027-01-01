// MCP Hub ToolProvider: stdio / Streamable HTTP (Keep-Alive) / OpenAPI 3.0+,
// Virtual Groups, SQLite FTS5 Smart Mode (search_tools / call_tool), and live health.
import { createHash } from "node:crypto";
import { SKILLS_EXTENSION_ID, SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import type {
  CallToolOutcome,
  DetailedTask,
  InputResponses,
} from "@modelcontextprotocol/client/ext/tasks";
import {
  NangoError,
  toolError,
  toolOk,
  type CapabilityGrant,
  type McpAppCspMeta,
  type McpServerConfig,
  type McpServerHealthDto,
  type PromptBlock,
  type ToolDefinition,
  type ToolExecContext,
  type ToolGroupConfig,
  type ToolMediaContentWrapper,
  type ToolProvider,
  type ToolRiskLevel,
} from "@nango/shared";
import { McpConnectionPool, type PooledClient, type ResolvedMcpAuth } from "./connection-pool.js";
import {
  invokeOpenApiTool,
  loadOpenApiTools,
  type CompiledOpenApiTool,
} from "./openapi-provider.js";
import {
  downloadMcpSkillFiles,
  listMcpSkills,
  readMcpSkillFile,
  type McpDownloadedSkill,
  type McpSkillFileReadResult,
  type McpSkillListingResult,
} from "./skills-ext.js";
import { McpTaskTracker, isTerminalMcpTaskStatus, type TrackedMcpTask } from "./tasks-ext.js";
import { matchesToolFilter } from "./tool-filter.js";
import { LocalToolIndex, type IndexedToolEntry } from "./tool-index.js";

export { MCP_MARKET_CATALOG, type MarketPreset } from "./market-catalog.js";
export { classifyHttpMethodRisk } from "./openapi-provider.js";
export { matchesToolFilter } from "./tool-filter.js";
export { LocalToolIndex } from "./tool-index.js";
export type { ResolvedMcpAuth } from "./connection-pool.js";
export type {
  McpDownloadedSkill,
  McpSkillFileEntry,
  McpSkillFileReadResult,
  McpSkillListingResult,
  McpSkillSummary,
} from "./skills-ext.js";
export type { TrackedMcpTask } from "./tasks-ext.js";
export type { CallToolOutcome, DetailedTask, InputResponses };

export type ServerHealthRecord = McpServerHealthDto;

export interface DiscoveredServerSnapshot {
  health: ServerHealthRecord;
  tools: Array<ToolDefinition & { rawName: string }>;
}

export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui" as const;

export interface McpAppResultEvent {
  serverId: string;
  toolName: string;
  rawToolName: string;
  resourceUri: string;
  html: string;
  csp?: McpAppCspMeta;
  toolInput: unknown;
  toolResult: unknown;
  ctx: ToolExecContext;
}

export interface McpHubOptions {
  getServers: () => readonly McpServerConfig[];
  getGroups?: () => readonly ToolGroupConfig[];
  resolveAuth?: (
    ref: string,
    opts?: { serviceType: "mcp" | "openapi"; userId?: string },
  ) => Promise<ResolvedMcpAuth | null> | ResolvedMcpAuth | null;
  getTimeouts?: () => { discoverySec: number; executionSec: number; keepAliveSec?: number };
  fetchImpl?: typeof fetch;
  onMcpAppResult?: (ev: McpAppResultEvent) => void | Promise<void>;
}

interface RegisteredToolMeta {
  serverId: string;
  rawName: string;
  def: ToolDefinition;
  openApi?: CompiledOpenApiTool;
  uiResourceUri?: string;
  uiVisibility?: readonly ("model" | "app")[];
}

const MAX_PREFIX_LEN = 24;
const MAX_TOOL_NAME_LEN = 64;
const HASH_LEN = 6;

function shortHash(input: string): string {
  return BigInt(`0x${createHash("sha1").update(input).digest("hex").slice(0, 12)}`)
    .toString(36)
    .padStart(HASH_LEN, "0")
    .slice(0, HASH_LEN);
}

function sanitizeMcpToolSegment(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "");
}

// CONTRACT: Deterministic, collision-resistant tool name matching ^[a-zA-Z0-9_-]+$ and <= 64 chars.
export function namespaceMcpTool(serverId: string, rawToolName: string): string {
  let prefix = sanitizeMcpToolSegment(serverId) || `mcp-${shortHash(serverId)}`;
  if (prefix.length > MAX_PREFIX_LEN) {
    const head = prefix.slice(0, MAX_PREFIX_LEN - 1 - HASH_LEN).replace(/[_-]+$/g, "") || "mcp";
    prefix = `${head}-${shortHash(serverId)}`;
  }
  const safeRaw = sanitizeMcpToolSegment(rawToolName) || "tool";
  const candidate = `${prefix}_${safeRaw}`;
  if (candidate.length <= MAX_TOOL_NAME_LEN) return candidate;
  const maxRawLen = Math.max(1, MAX_TOOL_NAME_LEN - prefix.length - 2 - HASH_LEN);
  const truncatedRaw =
    safeRaw.slice(0, maxRawLen).replace(/[_-]+$/g, "") || safeRaw.slice(0, maxRawLen);
  return `${prefix}_${truncatedRaw}-${shortHash(rawToolName)}`;
}

export function classifyMcpToolWrite(annotations?: {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}): { isWrite: boolean; riskLevel: ToolRiskLevel } {
  if (annotations?.destructiveHint === true) {
    return { isWrite: true, riskLevel: "high" };
  }
  if (annotations?.readOnlyHint === true) {
    return { isWrite: false, riskLevel: "low" };
  }
  if (annotations?.readOnlyHint === false) {
    return { isWrite: true, riskLevel: "low" };
  }
  // Unannotated MCP tools default to low-risk write (allowed when attended + allowWrites, suspended when unattended).
  return { isWrite: true, riskLevel: "low" };
}

// Normalize MCP CallToolResult: map isError -> TOOL_ERROR, dedupe structuredContent vs text,
// flatten text blocks, and preserve image parts as AI SDK content media.
export function normalizeMcpToolResult(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const r = raw as {
    isError?: unknown;
    structuredContent?: unknown;
    content?: unknown;
  };
  if (r.isError === undefined && r.structuredContent === undefined && !Array.isArray(r.content)) {
    return raw;
  }
  const parts = Array.isArray(r.content)
    ? (r.content as Array<{ type?: string; text?: string; data?: string; mimeType?: string }>)
    : [];
  const textParts = parts
    .filter((p) => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text!);
  const imageParts = parts.filter(
    (p) => p?.type === "image" && typeof p.data === "string" && typeof p.mimeType === "string",
  );

  if (r.isError === true) {
    const msg =
      textParts.join("\n").trim() ||
      (r.structuredContent !== undefined
        ? JSON.stringify(r.structuredContent)
        : "MCP tool execution failed.");
    return toolError("TOOL_ERROR", msg);
  }
  if (r.structuredContent !== undefined && imageParts.length === 0) {
    // Drop duplicate content[0].text when structuredContent is present.
    return toolOk(r.structuredContent);
  }
  if (imageParts.length > 0) {
    const media: Array<
      { type: "text"; text: string } | { type: "image-data"; data: string; mediaType: string }
    > = [];
    if (r.structuredContent !== undefined) {
      media.push({ type: "text", text: JSON.stringify(r.structuredContent) });
    } else if (textParts.length > 0) {
      media.push({ type: "text", text: textParts.join("\n") });
    }
    for (const img of imageParts) {
      media.push({ type: "image-data", data: img.data!, mediaType: img.mimeType! });
    }
    const wrapped: ToolMediaContentWrapper = { nangoMediaContent: media };
    return toolOk(wrapped);
  }
  if (textParts.length > 0) {
    return toolOk(textParts.join("\n"));
  }
  return raw;
}

export class McpHubToolProvider implements ToolProvider {
  readonly namespace = "mcp";
  private readonly opts: McpHubOptions;
  private readonly pool: McpConnectionPool;
  private readonly tasks = new McpTaskTracker();
  private readonly toolMap = new Map<string, RegisteredToolMeta>();
  private readonly health = new Map<string, ServerHealthRecord>();
  private readonly index = new LocalToolIndex();
  private readonly agentAllowedTools = new Map<string, Set<string>>();

  constructor(opts: McpHubOptions) {
    this.opts = opts;
    this.pool = new McpConnectionPool({
      resolveAuth: opts.resolveAuth,
      getKeepAliveSec: () => opts.getTimeouts?.().keepAliveSec ?? 0,
      fetchImpl: opts.fetchImpl,
    });
  }

  getServerHealth(): ServerHealthRecord[] {
    return this.opts.getServers().map(
      (s) =>
        this.health.get(s.id) ?? {
          serverId: s.id,
          transport: s.transport,
          status: "idle",
          toolCount: 0,
          updatedAt: new Date().toISOString(),
        },
    );
  }

  // Used by agent-loop.ts to unwrap call_tool metadata before SecurityGateway.evaluateToolCall().
  getToolMetadata(toolName: string): ToolDefinition | undefined {
    return this.toolMap.get(toolName)?.def;
  }

  // SECURITY: Only inject MCP server instructions for servers explicitly marked trustInstructions: true.
  promptBlocks(_caps: CapabilityGrant, mountedTools: ReadonlySet<string>): PromptBlock[] {
    const sections: string[] = [];
    const hasSmartMode = mountedTools.has("call_tool") || mountedTools.has("search_tools");
    for (const server of this.opts.getServers()) {
      if (!server.enabled || !server.trustInstructions) continue;
      const instr = this.health.get(server.id)?.instructions?.trim();
      if (!instr) continue;
      const serverMounted =
        hasSmartMode ||
        [...mountedTools].some((name) => this.toolMap.get(name)?.serverId === server.id);
      if (!serverMounted) continue;
      sections.push(`### \`${server.id}\`\n${instr}`);
    }
    if (sections.length === 0) return [];
    return [
      {
        id: "mcp.instructions",
        slot: "capabilities",
        placement: "system",
        title: "MCP Server Instructions",
        text: sections.join("\n\n"),
        maxChars: 2_000,
      },
    ];
  }

  async discoverServer(serverId: string, userId?: string): Promise<DiscoveredServerSnapshot> {
    const server = this.opts.getServers().find((s) => s.id === serverId);
    if (!server) {
      throw new NangoError("NOT_FOUND", `MCP server not found: ${serverId}`);
    }
    const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };
    try {
      const { tools: serverTools, pooled } = await this.discoverServerTools(
        server,
        timeouts.discoverySec * 1000,
        userId,
        true,
      );
      this.replaceServerTools(server, serverTools);
      const meta = await this.collectServerMetadata(server, timeouts.discoverySec * 1000, pooled);
      const record: ServerHealthRecord = {
        serverId: server.id,
        transport: server.transport,
        status: "connected",
        toolCount: serverTools.length,
        ...meta,
        updatedAt: new Date().toISOString(),
      };
      this.health.set(server.id, record);
      return {
        health: record,
        tools: serverTools.map((t) => ({ ...t.def, rawName: t.rawName })),
      };
    } catch (err) {
      // Personal-credential servers cannot be probed without a userId during anonymous startup warm-up.
      if (!userId && err instanceof NangoError && err.code === "POLICY_DENIED") {
        const idle: ServerHealthRecord = {
          serverId: server.id,
          transport: server.transport,
          status: "idle",
          toolCount: 0,
          updatedAt: new Date().toISOString(),
        };
        this.health.set(server.id, idle);
        return { health: idle, tools: [] };
      }
      const record: ServerHealthRecord = {
        serverId: server.id,
        transport: server.transport,
        status: "error",
        toolCount: 0,
        lastError: err instanceof Error ? err.message : String(err),
        updatedAt: new Date().toISOString(),
      };
      this.health.set(server.id, record);
      return { health: record, tools: [] };
    }
  }

  async discoverAll(userId?: string): Promise<ServerHealthRecord[]> {
    const enabled = this.opts.getServers().filter((s) => s.enabled);
    await Promise.allSettled(enabled.map((s) => this.discoverServer(s.id, userId)));
    return this.getServerHealth();
  }

  async listTools(caps: CapabilityGrant): Promise<ToolDefinition[]> {
    const enabledServers = this.opts.getServers().filter((s) => s.enabled);
    const groups = this.opts.getGroups?.() ?? [];
    const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };

    const grantedServers = new Set<string>((caps.mcpServers ?? []).filter((s) => s.trim() !== "*"));
    const groupToolFilter = new Map<string, Set<string> | null>(); // null = all tools from server

    for (const gid of caps.toolGroups ?? []) {
      const grp = groups.find((g) => g.id === gid);
      if (!grp) continue;
      for (const member of grp.members) {
        grantedServers.add(member.serverId);
        if (!member.tools || member.tools.length === 0) {
          groupToolFilter.set(member.serverId, null);
        } else if (groupToolFilter.get(member.serverId) !== null) {
          const set = groupToolFilter.get(member.serverId) ?? new Set<string>();
          for (const t of member.tools) set.add(t);
          groupToolFilter.set(member.serverId, set);
        }
      }
    }

    // SECURITY: Explicit MCP scope — empty mcpServers + toolGroups grants zero MCP tools (wildcard '*' is forbidden).
    const targetServers = enabledServers.filter((s) => grantedServers.has(s.id));

    const grantedDefs: ToolDefinition[] = [];

    for (const server of targetServers) {
      try {
        const { tools: serverTools, pooled } = await this.discoverServerTools(
          server,
          timeouts.discoverySec * 1000,
          caps.userId,
        );
        const prev = this.health.get(server.id);
        const meta = prev?.serverVersion
          ? {
              serverName: prev.serverName,
              serverVersion: prev.serverVersion,
              protocolVersion: prev.protocolVersion,
              capabilities: prev.capabilities,
              supportsTasks: prev.supportsTasks,
              supportsSkills: prev.supportsSkills,
              skillCount: prev.skillCount,
              instructions: prev.instructions,
              prompts: prev.prompts,
              resources: prev.resources,
              resourceTemplates: prev.resourceTemplates,
            }
          : await this.collectServerMetadata(server, timeouts.discoverySec * 1000, pooled);
        this.health.set(server.id, {
          serverId: server.id,
          transport: server.transport,
          status: "connected",
          toolCount: serverTools.length,
          ...meta,
          updatedAt: new Date().toISOString(),
        });

        this.replaceServerTools(server, serverTools);

        const directServerGrant = caps.mcpServers?.includes(server.id) ?? false;
        const allowedFromGroup = groupToolFilter.get(server.id);

        for (const entry of serverTools) {
          // Tools whose _meta.ui.visibility excludes "model" are app-only and hidden from agents.
          if (entry.uiVisibility && !entry.uiVisibility.includes("model")) {
            continue;
          }
          const permitted =
            directServerGrant ||
            allowedFromGroup === null ||
            (allowedFromGroup !== undefined &&
              (allowedFromGroup.has(entry.rawName) || allowedFromGroup.has(entry.def.name)));
          if (permitted) {
            grantedDefs.push(entry.def);
          }
        }
      } catch (err) {
        this.health.set(server.id, {
          serverId: server.id,
          transport: server.transport,
          status: "error",
          toolCount: 0,
          lastError: err instanceof Error ? err.message : String(err),
          updatedAt: new Date().toISOString(),
        });
      }
    }

    this.agentAllowedTools.set(
      this.agentScopeKey(caps.agentId, caps.userId),
      new Set(grantedDefs.map((d) => d.name)),
    );

    if (caps.toolDiscoveryMode === "smart" && grantedDefs.length > 0) {
      return [
        {
          name: "search_tools",
          description:
            "Search available external MCP and OpenAPI tools by keyword and return matching tool schemas.",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Search keywords" },
              limit: { type: "number", description: "Max results (default 8)" },
            },
            required: ["query"],
          },
          isWrite: false,
          riskLevel: "low",
        },
        {
          name: "call_tool",
          description: "Invoke a tool previously discovered via search_tools.",
          inputSchema: {
            type: "object",
            properties: {
              toolName: { type: "string", description: "Exact namespaced tool name" },
              args: { type: "object", description: "Arguments matching the tool input schema" },
            },
            required: ["toolName"],
          },
          isWrite: false,
          riskLevel: "low",
          untrustedOutput: true,
        },
      ];
    }

    return grantedDefs;
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    if (toolName === "search_tools") {
      const { query = "", limit = 8 } = (args && typeof args === "object" ? args : {}) as {
        query?: string;
        limit?: number;
      };
      const allowed = this.getAllowedTools(ctx.agentId, ctx.userId);
      const matches = this.index.search(String(query), allowed, Math.min(Number(limit) || 8, 20));
      return {
        count: matches.length,
        tools: matches.map((m) => ({
          name: m.name,
          description: m.description,
          inputSchema: m.inputSchema,
        })),
      };
    }

    if (toolName === "call_tool") {
      const { toolName: targetName, args: targetArgs } = (
        args && typeof args === "object" ? args : {}
      ) as { toolName?: string; args?: unknown };
      if (!targetName) {
        throw new NangoError("INVALID_STATE", "call_tool requires 'toolName'");
      }
      const allowed = this.getAllowedTools(ctx.agentId, ctx.userId);
      if (allowed && !allowed.has(targetName)) {
        throw new NangoError(
          "POLICY_DENIED",
          `Tool '${targetName}' is not granted to agent '${ctx.agentId}'`,
        );
      }
      return this.invokeDirect(targetName, targetArgs, ctx);
    }

    return this.invokeDirect(toolName, args, ctx);
  }

  async invokeDirect(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    const mapping = this.toolMap.get(toolName);
    if (!mapping) {
      throw new NangoError("NOT_FOUND", `Unknown MCP/OpenAPI tool: ${toolName}`);
    }
    const server = this.opts.getServers().find((s) => s.id === mapping.serverId && s.enabled);
    if (!server) {
      throw new NangoError("NOT_FOUND", `Server '${mapping.serverId}' is unavailable`);
    }
    const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };

    if (mapping.openApi) {
      return this.invokeOpenApiMapping(mapping.openApi, server, args, ctx, timeouts.executionSec);
    }

    const pooled = await this.pool.getOrConnect(server, ctx.userId);
    const raw = await pooled.client.callTool(
      {
        name: mapping.rawName,
        arguments: (args && typeof args === "object" ? args : {}) as Record<string, unknown>,
      },
      { timeout: ctx.timeoutMs ?? timeouts.executionSec * 1000, signal: ctx.signal },
    );
    const normalized = normalizeMcpToolResult(raw);

    if (
      server.interactiveUi !== false &&
      mapping.uiResourceUri &&
      this.opts.onMcpAppResult &&
      ctx.sessionId
    ) {
      try {
        const res = (await pooled.client.readResource(
          { uri: mapping.uiResourceUri },
          { timeout: timeouts.executionSec * 1000 },
        )) as {
          contents?: Array<{
            text?: string;
            mimeType?: string;
            [key: string]: unknown;
          }>;
        };
        const content = res?.contents?.find((c) => typeof c.text === "string");
        if (content?.text) {
          const meta = content["_meta"] as { ui?: { csp?: McpAppCspMeta } } | undefined;
          await this.opts.onMcpAppResult({
            serverId: server.id,
            toolName: mapping.def.name,
            rawToolName: mapping.rawName,
            resourceUri: mapping.uiResourceUri,
            html: content.text,
            csp: meta?.ui?.csp,
            toolInput: args,
            toolResult: normalized,
            ctx,
          });
        }
      } catch {
        // Non-fatal: fall back to the text/structured tool result if ui:// resource fetch fails.
      }
    }

    return normalized;
  }

  // SECURITY: View-originated MCP Apps tools/call is restricted to same-server tools with "app" visibility.
  getAppTool(
    serverId: string,
    rawToolName: string,
  ): { namespacedName: string; rawName: string; def: ToolDefinition } | null {
    for (const entry of this.toolMap.values()) {
      if (entry.serverId !== serverId) continue;
      if (entry.rawName !== rawToolName && entry.def.name !== rawToolName) continue;
      if (entry.uiVisibility && !entry.uiVisibility.includes("app")) return null;
      return { namespacedName: entry.def.name, rawName: entry.rawName, def: entry.def };
    }
    return null;
  }

  private async invokeOpenApiMapping(
    openApi: Parameters<typeof invokeOpenApiTool>[0],
    server: McpServerConfig,
    args: unknown,
    ctx: ToolExecContext,
    executionSec: number,
  ): Promise<unknown> {
    const auth = server.credentialRef
      ? await this.opts.resolveAuth?.(server.credentialRef, {
          serviceType: "openapi",
          userId: ctx.userId,
        })
      : null;
    return invokeOpenApiTool(
      openApi,
      server,
      args,
      auth ?? null,
      ctx.signal,
      ctx.timeoutMs ?? executionSec * 1000,
      this.opts.fetchImpl,
    );
  }

  private async withMcpClient<T>(
    serverId: string,
    userId: string | undefined,
    fn: (
      pooled: PooledClient,
      timeouts: { discoverySec: number; executionSec: number },
    ) => Promise<T>,
  ): Promise<T> {
    const server = this.getEnabledMcpServerOrThrow(serverId);
    const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };
    const pooled = await this.pool.getOrConnect(server, userId);
    return fn(pooled, timeouts);
  }

  // Task-aware tool invocation used by Inspector & Verification.
  async callTool(
    serverId: string,
    toolName: string,
    args: unknown,
    ctx: ToolExecContext,
  ): Promise<{ kind: "result"; result: unknown } | { kind: "task"; task: TrackedMcpTask }> {
    const server = this.opts.getServers().find((s) => s.id === serverId && s.enabled);
    if (!server) {
      throw new NangoError("NOT_FOUND", `Server '${serverId}' is unavailable`);
    }
    const mapping = this.toolMap.get(toolName);
    const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };

    if (server.transport === "openapi") {
      if (!mapping?.openApi) {
        throw new NangoError("NOT_FOUND", `Unknown OpenAPI tool: ${toolName}`);
      }
      const result = await this.invokeOpenApiMapping(
        mapping.openApi,
        server,
        args,
        ctx,
        timeouts.executionSec,
      );
      return { kind: "result", result };
    }

    const rawName = mapping && mapping.serverId === serverId ? mapping.rawName : toolName;
    const pooled = await this.pool.getOrConnect(server, ctx.userId);
    const outcome = await pooled.tasksExt.callTool(
      {
        name: rawName,
        arguments: (args && typeof args === "object" ? args : {}) as Record<string, unknown>,
      },
      { timeout: ctx.timeoutMs ?? timeouts.executionSec * 1000, signal: ctx.signal },
    );
    if (outcome.kind === "task") {
      const created = outcome.task;
      let tracked = this.tasks.remember(serverId, ctx.userId, created as DetailedTask, {
        toolName: rawName,
        initial: created,
      });
      try {
        const detailed = await pooled.tasksExt.get(created.taskId, {
          timeout: timeouts.discoverySec * 1000,
          signal: ctx.signal,
        });
        tracked = this.tasks.remember(serverId, ctx.userId, detailed, { toolName: rawName });
      } catch {
        // Keep initial snapshot if immediate tasks/get fails.
      }
      return { kind: "task", task: tracked };
    }
    return { kind: "result", result: outcome.result };
  }

  async readResource(serverId: string, uri: string, userId?: string): Promise<unknown> {
    return this.withMcpClient(serverId, userId, (pooled, timeouts) =>
      pooled.client.readResource({ uri }, { timeout: timeouts.executionSec * 1000 }),
    );
  }

  async getPrompt(
    serverId: string,
    name: string,
    args?: Record<string, string>,
    userId?: string,
  ): Promise<unknown> {
    return this.withMcpClient(serverId, userId, (pooled, timeouts) =>
      pooled.client.getPrompt(
        { name, ...(args && Object.keys(args).length > 0 ? { arguments: args } : {}) },
        { timeout: timeouts.executionSec * 1000 },
      ),
    );
  }

  async listServerTasks(serverId: string, userId?: string): Promise<TrackedMcpTask[]> {
    const tracked = this.tasks.getMap(serverId, userId);
    if (!tracked || tracked.size === 0) return [];
    const server = this.opts.getServers().find((s) => s.id === serverId && s.enabled);
    if (server && server.transport !== "openapi") {
      const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };
      const pooled = await this.pool.getOrConnect(server, userId);
      await Promise.allSettled(
        [...tracked.values()]
          .filter((t) => !isTerminalMcpTaskStatus(t.status))
          .map(async (t) => {
            const latest = await pooled.tasksExt.get(t.taskId, {
              timeout: timeouts.discoverySec * 1000,
            });
            this.tasks.remember(serverId, userId, latest);
          }),
      );
    }
    return this.tasks.listSorted(serverId, userId);
  }

  async getTask(serverId: string, taskId: string, userId?: string): Promise<TrackedMcpTask> {
    return this.withMcpClient(serverId, userId, async (pooled, timeouts) => {
      const latest = await pooled.tasksExt.get(taskId, { timeout: timeouts.discoverySec * 1000 });
      return this.tasks.remember(serverId, userId, latest);
    });
  }

  async updateTask(
    serverId: string,
    taskId: string,
    inputResponses: InputResponses,
    userId?: string,
  ): Promise<TrackedMcpTask> {
    return this.withMcpClient(serverId, userId, async (pooled, timeouts) => {
      await pooled.tasksExt.update(taskId, inputResponses, {
        timeout: timeouts.executionSec * 1000,
      });
      const latest = await pooled.tasksExt.get(taskId, { timeout: timeouts.discoverySec * 1000 });
      return this.tasks.remember(serverId, userId, latest);
    });
  }

  async cancelTask(serverId: string, taskId: string, userId?: string): Promise<TrackedMcpTask> {
    return this.withMcpClient(serverId, userId, async (pooled, timeouts) => {
      await pooled.tasksExt.cancel(taskId, { timeout: timeouts.discoverySec * 1000 });
      try {
        const latest = await pooled.tasksExt.get(taskId, { timeout: timeouts.discoverySec * 1000 });
        return this.tasks.remember(serverId, userId, latest);
      } catch {
        const prev = this.tasks.getMap(serverId, userId)?.get(taskId)?.latest;
        const cancelled = { ...(prev ?? { taskId }), status: "cancelled" } as DetailedTask;
        return this.tasks.remember(serverId, userId, cancelled);
      }
    });
  }

  async listSkills(serverId: string, userId?: string): Promise<McpSkillListingResult> {
    return this.withMcpClient(serverId, userId, (pooled, timeouts) =>
      listMcpSkills(pooled, timeouts.discoverySec * 1000),
    );
  }

  async readSkillFile(
    serverId: string,
    skillUri: string,
    relPath?: string,
    userId?: string,
  ): Promise<McpSkillFileReadResult> {
    return this.withMcpClient(serverId, userId, (pooled, timeouts) =>
      readMcpSkillFile(pooled, skillUri, relPath, timeouts.executionSec * 1000),
    );
  }

  async downloadSkillFiles(
    serverId: string,
    skillUri: string,
    userId?: string,
  ): Promise<McpDownloadedSkill> {
    return this.withMcpClient(serverId, userId, (pooled, timeouts) =>
      downloadMcpSkillFiles(pooled, skillUri, timeouts.executionSec * 1000),
    );
  }

  async disconnectServer(serverId: string): Promise<void> {
    for (const [name, meta] of this.toolMap) {
      if (meta.serverId === serverId) this.toolMap.delete(name);
    }
    this.health.delete(serverId);
    this.tasks.deleteServer(serverId);
    this.index.removeServer(serverId);
    await this.pool.disconnectServer(serverId);
  }

  async syncServers(): Promise<void> {
    const activeIds = new Set(
      this.opts
        .getServers()
        .filter((s) => s.enabled)
        .map((s) => s.id),
    );
    const staleIds = new Set<string>();
    for (const key of this.pool.keys()) {
      const serverId = key.split("::")[0]!;
      if (!activeIds.has(serverId)) staleIds.add(serverId);
    }
    for (const serverId of this.health.keys()) {
      if (!activeIds.has(serverId)) staleIds.add(serverId);
    }
    for (const meta of this.toolMap.values()) {
      if (!activeIds.has(meta.serverId)) staleIds.add(meta.serverId);
    }
    await Promise.allSettled([...staleIds].map((id) => this.disconnectServer(id)));
  }

  async closeAll(): Promise<void> {
    this.toolMap.clear();
    this.health.clear();
    this.tasks.clear();
    this.index.close();
    await this.pool.closeAll();
  }

  private agentScopeKey(agentId: string, userId?: string): string {
    return `${agentId}::${userId ?? ""}`;
  }

  private getAllowedTools(agentId: string, userId?: string): Set<string> | undefined {
    return (
      this.agentAllowedTools.get(this.agentScopeKey(agentId, userId)) ??
      this.agentAllowedTools.get(this.agentScopeKey(agentId))
    );
  }

  private replaceServerTools(
    server: McpServerConfig,
    entries: readonly RegisteredToolMeta[],
  ): void {
    for (const [name, meta] of this.toolMap) {
      if (meta.serverId === server.id) this.toolMap.delete(name);
    }
    const indexed: IndexedToolEntry[] = [];
    for (const entry of entries) {
      this.toolMap.set(entry.def.name, entry);
      indexed.push({ serverId: server.id, serverGroup: server.group, def: entry.def });
    }
    this.index.upsertServer(server.id, indexed);
  }

  private getEnabledMcpServerOrThrow(serverId: string): McpServerConfig {
    const server = this.opts.getServers().find((s) => s.id === serverId && s.enabled);
    if (!server) {
      throw new NangoError("NOT_FOUND", `MCP server '${serverId}' is unavailable`);
    }
    if (server.transport === "openapi") {
      throw new NangoError("INVALID_STATE", `Server '${serverId}' uses OpenAPI transport`);
    }
    return server;
  }

  private async collectServerMetadata(
    server: McpServerConfig,
    timeoutMs: number,
    pooledArg?: PooledClient,
  ): Promise<
    Pick<
      ServerHealthRecord,
      | "serverName"
      | "serverVersion"
      | "protocolVersion"
      | "capabilities"
      | "supportsTasks"
      | "supportsSkills"
      | "skillCount"
      | "instructions"
      | "prompts"
      | "resources"
      | "resourceTemplates"
    >
  > {
    if (server.transport === "openapi") {
      return { serverName: server.id, capabilities: { openapi: true } };
    }
    const pooled = pooledArg ?? this.pool.get(server.id);
    const targetClient = pooled?.client;
    if (!targetClient) return {};
    const info = targetClient.getServerVersion();
    const caps = targetClient.getServerCapabilities() as Record<string, unknown> | undefined;
    const instructions = targetClient.getInstructions();
    const extensions = caps?.extensions as Record<string, unknown> | undefined;
    const supportsTasks = Boolean(extensions?.["io.modelcontextprotocol/tasks"] || caps?.tasks);
    const skillsClient =
      pooled?.skillsClient ?? new SkillsClient(targetClient, { skipInvalid: true });
    const supportsSkills = Boolean(
      extensions?.[SKILLS_EXTENSION_ID] || caps?.skills || skillsClient.supported,
    );
    let skillCount: number | undefined;
    if (supportsSkills) {
      try {
        const listing = await skillsClient.list(undefined, { timeout: timeoutMs });
        skillCount = listing.skills.length;
        if (pooled) {
          pooled.skillsCache.clear();
          for (const s of listing.skills) pooled.skillsCache.set(s.uri, s);
        }
      } catch {
        // Optional capability
      }
    }
    let prompts: ServerHealthRecord["prompts"];
    let resources: ServerHealthRecord["resources"];
    let resourceTemplates: ServerHealthRecord["resourceTemplates"];
    if (caps?.prompts) {
      try {
        const res = await targetClient.listPrompts(undefined, { timeout: timeoutMs });
        prompts = res.prompts.map((p) => ({
          name: p.name,
          description: p.description,
          arguments: p.arguments?.map((a) => ({
            name: a.name,
            description: a.description,
            required: a.required,
          })),
        }));
      } catch {
        // Optional capability
      }
    }
    if (caps?.resources) {
      try {
        const res = await targetClient.listResources(undefined, { timeout: timeoutMs });
        resources = res.resources.map((r) => ({
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
        }));
      } catch {
        // Optional capability
      }
      try {
        const tpl = await targetClient.listResourceTemplates(undefined, { timeout: timeoutMs });
        resourceTemplates = tpl.resourceTemplates.map((t) => ({
          uriTemplate: t.uriTemplate,
          name: t.name,
          description: t.description,
          mimeType: t.mimeType,
        }));
      } catch {
        // Optional capability
      }
    }
    return {
      serverName: info?.name,
      serverVersion: info?.version,
      protocolVersion: targetClient.getNegotiatedProtocolVersion(),
      capabilities: caps,
      supportsTasks,
      supportsSkills,
      skillCount,
      instructions,
      prompts,
      resources,
      resourceTemplates,
    };
  }

  private async discoverServerTools(
    server: McpServerConfig,
    timeoutMs: number,
    userId?: string,
    forceReconnect = false,
  ): Promise<{ tools: RegisteredToolMeta[]; pooled?: PooledClient }> {
    if (server.transport === "openapi") {
      const compiled = await loadOpenApiTools(
        server,
        server.id,
        namespaceMcpTool,
        this.opts.fetchImpl,
      );
      return {
        tools: compiled.map((c) => ({
          serverId: server.id,
          rawName: c.rawName,
          def: { ...c.def, untrustedOutput: true },
          openApi: c,
        })),
      };
    }

    const pooled = await this.pool.getOrConnect(server, userId, forceReconnect);
    const listed = await pooled.client.listTools(undefined, { timeout: timeoutMs });
    const out: RegisteredToolMeta[] = [];

    for (const t of listed.tools) {
      const risk = classifyMcpToolWrite(
        t.annotations as { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined,
      );
      if (!matchesToolFilter({ rawName: t.name, isWrite: risk.isWrite }, server.toolFilter)) {
        continue;
      }
      const namespaced = namespaceMcpTool(server.id, t.name);
      const taskSupport = (
        t as { execution?: { taskSupport?: "optional" | "required" | "forbidden" } }
      ).execution?.taskSupport;
      const toolRecord = t as Record<string, unknown>;
      const uiMeta = (
        toolRecord["_meta"] as
          | {
              ui?: {
                resourceUri?: unknown;
                visibility?: unknown;
              };
            }
          | undefined
      )?.ui;
      const uiResourceUri =
        typeof uiMeta?.resourceUri === "string" && uiMeta.resourceUri.startsWith("ui://")
          ? uiMeta.resourceUri
          : undefined;
      const uiVisibility = Array.isArray(uiMeta?.visibility)
        ? uiMeta.visibility.filter((v): v is "model" | "app" => v === "model" || v === "app")
        : undefined;

      out.push({
        serverId: server.id,
        rawName: t.name,
        ...(uiResourceUri ? { uiResourceUri } : {}),
        ...(uiVisibility ? { uiVisibility } : {}),
        def: {
          name: namespaced,
          description: t.description ?? `MCP tool ${t.name} from ${server.id}`,
          inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
            type: "object",
            properties: {},
          },
          isWrite: risk.isWrite,
          riskLevel: risk.riskLevel,
          untrustedOutput: true,
          ...(taskSupport ? { taskSupport } : {}),
        },
      });
    }
    return { tools: out, pooled };
  }
}
