// MCP Hub ToolProvider: stdio / Streamable HTTP (Keep-Alive) / OpenAPI 3.0+,
// Virtual Groups, SQLite FTS5 Smart Mode (search_tools / call_tool), and live health.
import { createHash } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  TasksClientExtension,
  type CallToolOutcome,
  type DetailedTask,
  type InputResponses,
} from "@modelcontextprotocol/client/ext/tasks";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  NangoError,
  type CapabilityGrant,
  type McpServerConfig,
  type ToolDefinition,
  type ToolExecContext,
  type ToolGroupConfig,
  type ToolProvider,
  type ToolRiskLevel,
} from "@nango/shared";
import {
  invokeOpenApiTool,
  loadOpenApiTools,
  type CompiledOpenApiTool,
} from "./openapi-provider.js";
import { assertSafeOutboundUrl } from "./ssrf.js";
import { matchesToolFilter } from "./tool-filter.js";
import { LocalToolIndex, type IndexedToolEntry } from "./tool-index.js";

export { MCP_MARKET_CATALOG, type MarketPreset } from "./market-catalog.js";
export { assertSafeOutboundUrl } from "./ssrf.js";
export { classifyHttpMethodRisk } from "./openapi-provider.js";
export { matchesToolFilter } from "./tool-filter.js";
export { LocalToolIndex } from "./tool-index.js";

export interface ResolvedMcpAuth {
  headers: Record<string, string>;
  queryParams: Record<string, string>;
  env: Record<string, string>;
  isPersonal?: boolean;
}

export type { CallToolOutcome, DetailedTask, InputResponses };

export interface TrackedMcpTask {
  taskId: string;
  toolName?: string;
  status: DetailedTask["status"];
  statusMessage?: string;
  createdAt?: string;
  lastUpdatedAt?: string;
  pollIntervalMs?: number;
  latest: DetailedTask;
  snapshots: {
    initial?: unknown;
    firstStatus?: DetailedTask;
    final?: DetailedTask;
  };
}

function isTerminalMcpTaskStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export interface ServerHealthRecord {
  serverId: string;
  transport: McpServerConfig["transport"];
  status: "connected" | "error" | "idle";
  toolCount: number;
  serverName?: string;
  serverVersion?: string;
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  supportsTasks?: boolean;
  instructions?: string;
  prompts?: Array<{
    name: string;
    description?: string;
    arguments?: Array<{ name: string; description?: string; required?: boolean }>;
  }>;
  resources?: Array<{ uri: string; name?: string; description?: string; mimeType?: string }>;
  resourceTemplates?: Array<{
    uriTemplate: string;
    name?: string;
    description?: string;
    mimeType?: string;
  }>;
  lastError?: string;
  updatedAt: string;
}

export interface DiscoveredServerSnapshot {
  health: ServerHealthRecord;
  tools: Array<ToolDefinition & { rawName: string }>;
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
}

const SAFE_ENV_KEYS = new Set(
  [
    "PATH",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "COMSPEC",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "USER",
    "USERNAME",
    "SHELL",
    "APPDATA",
    "LOCALAPPDATA",
    "NODE_ENV",
    "PATHEXT",
    "WINDIR",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "SYSTEMDRIVE",
    "HOMEDRIVE",
    "HOMEPATH",
  ].map((k) => k.toUpperCase()),
);

function buildSafeChildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && SAFE_ENV_KEYS.has(k.toUpperCase())) {
      env[k] = v;
    }
  }
  return env;
}

interface PooledClient {
  client: Client;
  tasksExt: TasksClientExtension;
  signature: string;
  keepAliveTimer?: ReturnType<typeof setInterval>;
}

interface RegisteredToolMeta {
  serverId: string;
  rawName: string;
  def: ToolDefinition;
  openApi?: CompiledOpenApiTool;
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

function sanitizeSegment(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "");
}

// CONTRACT: Deterministic, collision-resistant tool name matching ^[a-zA-Z0-9_-]+$ and <= 64 chars.
export function namespaceMcpTool(serverId: string, rawToolName: string): string {
  let prefix = sanitizeSegment(serverId) || `mcp-${shortHash(serverId)}`;
  if (prefix.length > MAX_PREFIX_LEN) {
    const head = prefix.slice(0, MAX_PREFIX_LEN - 1 - HASH_LEN).replace(/[_-]+$/g, "") || "mcp";
    prefix = `${head}-${shortHash(serverId)}`;
  }
  const safeRaw = sanitizeSegment(rawToolName) || "tool";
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
}): { isWrite: boolean; riskLevel: ToolRiskLevel; requiresApproval: boolean } {
  if (annotations?.destructiveHint === true) {
    return { isWrite: true, riskLevel: "critical", requiresApproval: true };
  }
  if (annotations?.readOnlyHint === false) {
    return { isWrite: true, riskLevel: "high", requiresApproval: false };
  }
  return { isWrite: false, riskLevel: "low", requiresApproval: false };
}

export class McpHubToolProvider implements ToolProvider {
  readonly namespace = "mcp";
  private readonly opts: McpHubOptions;
  private readonly pool = new Map<string, PooledClient>();
  private readonly toolMap = new Map<string, RegisteredToolMeta>();
  private readonly health = new Map<string, ServerHealthRecord>();
  private readonly serverTasks = new Map<string, Map<string, TrackedMcpTask>>();
  private readonly index = new LocalToolIndex();
  private readonly agentAllowedTools = new Map<string, Set<string>>();

  constructor(opts: McpHubOptions) {
    this.opts = opts;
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

  async discoverServer(serverId: string, userId?: string): Promise<DiscoveredServerSnapshot> {
    const server = this.opts.getServers().find((s) => s.id === serverId);
    if (!server) {
      throw new NangoError("NOT_FOUND", `MCP server not found: ${serverId}`);
    }
    const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };
    try {
      const { tools: serverTools, client } = await this.discoverServerTools(
        server,
        timeouts.discoverySec * 1000,
        userId,
      );
      this.replaceServerTools(server, serverTools);
      const meta = await this.collectServerMetadata(server, timeouts.discoverySec * 1000, client);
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

    // Determine which servers & specific tools are granted to this agent.
    const hasExplicitScope =
      (caps.mcpServers && caps.mcpServers.length > 0) ||
      (caps.toolGroups && caps.toolGroups.length > 0);
    const grantedServers = new Set<string>(caps.mcpServers ?? []);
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

    const targetServers = hasExplicitScope
      ? enabledServers.filter((s) => grantedServers.has(s.id))
      : enabledServers;

    const grantedDefs: ToolDefinition[] = [];

    for (const server of targetServers) {
      try {
        const { tools: serverTools, client } = await this.discoverServerTools(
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
              instructions: prev.instructions,
              prompts: prev.prompts,
              resources: prev.resources,
            }
          : await this.collectServerMetadata(server, timeouts.discoverySec * 1000, client);
        this.health.set(server.id, {
          serverId: server.id,
          transport: server.transport,
          status: "connected",
          toolCount: serverTools.length,
          ...meta,
          updatedAt: new Date().toISOString(),
        });

        this.replaceServerTools(server, serverTools);

        const directServerGrant =
          !hasExplicitScope || (caps.mcpServers?.includes(server.id) ?? false);
        const allowedFromGroup = groupToolFilter.get(server.id);

        for (const entry of serverTools) {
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
      const auth = server.credentialRef
        ? await this.opts.resolveAuth?.(server.credentialRef, {
            serviceType: "openapi",
            userId: ctx.userId,
          })
        : null;
      return invokeOpenApiTool(
        mapping.openApi,
        server,
        args,
        auth ?? null,
        ctx.signal,
        timeouts.executionSec * 1000,
        this.opts.fetchImpl,
      );
    }

    const pooled = await this.getOrConnectPooled(server, ctx.userId);
    return pooled.client.callTool(
      {
        name: mapping.rawName,
        arguments: (args && typeof args === "object" ? args : {}) as Record<string, unknown>,
      },
      { timeout: timeouts.executionSec * 1000, signal: ctx.signal },
    );
  }

  // Unified task-aware tool invocation shared by Inspector, Agents, and Verification.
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
      const auth = server.credentialRef
        ? await this.opts.resolveAuth?.(server.credentialRef, {
            serviceType: "openapi",
            userId: ctx.userId,
          })
        : null;
      const result = await invokeOpenApiTool(
        mapping.openApi,
        server,
        args,
        auth ?? null,
        ctx.signal,
        timeouts.executionSec * 1000,
        this.opts.fetchImpl,
      );
      return { kind: "result", result };
    }

    const rawName = mapping && mapping.serverId === serverId ? mapping.rawName : toolName;
    const pooled = await this.getOrConnectPooled(server, ctx.userId);
    const outcome = await pooled.tasksExt.callTool(
      {
        name: rawName,
        arguments: (args && typeof args === "object" ? args : {}) as Record<string, unknown>,
      },
      { timeout: timeouts.executionSec * 1000, signal: ctx.signal },
    );
    if (outcome.kind === "task") {
      const created = outcome.task;
      let tracked = this.rememberTask(serverId, created as DetailedTask, {
        toolName: rawName,
        initial: created,
      });
      try {
        const detailed = await pooled.tasksExt.get(created.taskId, {
          timeout: timeouts.discoverySec * 1000,
          signal: ctx.signal,
        });
        tracked = this.rememberTask(serverId, detailed, { toolName: rawName });
      } catch {
        // Keep initial snapshot if immediate tasks/get fails.
      }
      return { kind: "task", task: tracked };
    }
    return { kind: "result", result: outcome.result };
  }

  async readResource(serverId: string, uri: string, userId?: string): Promise<unknown> {
    const server = this.getEnabledMcpServerOrThrow(serverId);
    const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };
    const pooled = await this.getOrConnectPooled(server, userId);
    return pooled.client.readResource({ uri }, { timeout: timeouts.executionSec * 1000 });
  }

  async getPrompt(
    serverId: string,
    name: string,
    args?: Record<string, string>,
    userId?: string,
  ): Promise<unknown> {
    const server = this.getEnabledMcpServerOrThrow(serverId);
    const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };
    const pooled = await this.getOrConnectPooled(server, userId);
    return pooled.client.getPrompt(
      { name, ...(args && Object.keys(args).length > 0 ? { arguments: args } : {}) },
      { timeout: timeouts.executionSec * 1000 },
    );
  }

  async listServerTasks(serverId: string, userId?: string): Promise<TrackedMcpTask[]> {
    const tracked = this.serverTasks.get(serverId);
    if (!tracked || tracked.size === 0) return [];
    const server = this.opts.getServers().find((s) => s.id === serverId && s.enabled);
    if (server && server.transport !== "openapi") {
      const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };
      const pooled = await this.getOrConnectPooled(server, userId);
      await Promise.allSettled(
        [...tracked.values()]
          .filter((t) => !isTerminalMcpTaskStatus(t.status))
          .map(async (t) => {
            const latest = await pooled.tasksExt.get(t.taskId, {
              timeout: timeouts.discoverySec * 1000,
            });
            this.rememberTask(serverId, latest);
          }),
      );
    }
    return [...tracked.values()].sort((a, b) =>
      (b.lastUpdatedAt ?? b.createdAt ?? "").localeCompare(a.lastUpdatedAt ?? a.createdAt ?? ""),
    );
  }

  async getTask(serverId: string, taskId: string, userId?: string): Promise<TrackedMcpTask> {
    const server = this.getEnabledMcpServerOrThrow(serverId);
    const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };
    const pooled = await this.getOrConnectPooled(server, userId);
    const latest = await pooled.tasksExt.get(taskId, { timeout: timeouts.discoverySec * 1000 });
    return this.rememberTask(serverId, latest);
  }

  async updateTask(
    serverId: string,
    taskId: string,
    inputResponses: InputResponses,
    userId?: string,
  ): Promise<TrackedMcpTask> {
    const server = this.getEnabledMcpServerOrThrow(serverId);
    const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };
    const pooled = await this.getOrConnectPooled(server, userId);
    await pooled.tasksExt.update(taskId, inputResponses, {
      timeout: timeouts.executionSec * 1000,
    });
    const latest = await pooled.tasksExt.get(taskId, { timeout: timeouts.discoverySec * 1000 });
    return this.rememberTask(serverId, latest);
  }

  async cancelTask(serverId: string, taskId: string, userId?: string): Promise<TrackedMcpTask> {
    const server = this.getEnabledMcpServerOrThrow(serverId);
    const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };
    const pooled = await this.getOrConnectPooled(server, userId);
    await pooled.tasksExt.cancel(taskId, { timeout: timeouts.discoverySec * 1000 });
    try {
      const latest = await pooled.tasksExt.get(taskId, { timeout: timeouts.discoverySec * 1000 });
      return this.rememberTask(serverId, latest);
    } catch {
      const prev = this.serverTasks.get(serverId)?.get(taskId)?.latest;
      const cancelled = { ...(prev ?? { taskId }), status: "cancelled" } as DetailedTask;
      return this.rememberTask(serverId, cancelled);
    }
  }

  async disconnectServer(serverId: string): Promise<void> {
    const toClose: PooledClient[] = [];
    for (const [key, entry] of this.pool) {
      if (key === serverId || key.startsWith(`${serverId}::`)) {
        if (entry.keepAliveTimer) clearInterval(entry.keepAliveTimer);
        toClose.push(entry);
        this.pool.delete(key);
      }
    }
    for (const [name, meta] of this.toolMap) {
      if (meta.serverId === serverId) this.toolMap.delete(name);
    }
    this.health.delete(serverId);
    this.serverTasks.delete(serverId);
    this.index.removeServer(serverId);
    await Promise.allSettled(toClose.map((e) => e.client.close()));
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
    const entries = [...this.pool.values()];
    this.pool.clear();
    this.toolMap.clear();
    this.health.clear();
    this.index.close();
    for (const e of entries) {
      if (e.keepAliveTimer) clearInterval(e.keepAliveTimer);
    }
    await Promise.allSettled(entries.map((e) => e.client.close()));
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

  // Keep at most 3 milestone snapshots per task (initial, first poll status, final) to avoid poll bloat.
  private rememberTask(
    serverId: string,
    latest: DetailedTask,
    opts?: { toolName?: string; initial?: unknown },
  ): TrackedMcpTask {
    let map = this.serverTasks.get(serverId);
    if (!map) {
      map = new Map();
      this.serverTasks.set(serverId, map);
    }
    const existing = map.get(latest.taskId);
    const snapshots: TrackedMcpTask["snapshots"] = { ...(existing?.snapshots ?? {}) };
    if (opts?.initial !== undefined && snapshots.initial === undefined) {
      snapshots.initial = opts.initial;
    }
    if (isTerminalMcpTaskStatus(latest.status)) {
      snapshots.final = latest;
    } else if (opts?.initial === undefined && snapshots.firstStatus === undefined) {
      snapshots.firstStatus = latest;
    }
    const record: TrackedMcpTask = {
      taskId: latest.taskId,
      toolName: opts?.toolName ?? existing?.toolName,
      status: latest.status,
      statusMessage: latest.statusMessage,
      createdAt: latest.createdAt ?? existing?.createdAt,
      lastUpdatedAt: latest.lastUpdatedAt,
      pollIntervalMs: latest.pollIntervalMs,
      latest,
      snapshots,
    };
    map.set(latest.taskId, record);
    return record;
  }

  private async collectServerMetadata(
    server: McpServerConfig,
    timeoutMs: number,
    client?: Client,
  ): Promise<
    Pick<
      ServerHealthRecord,
      | "serverName"
      | "serverVersion"
      | "protocolVersion"
      | "capabilities"
      | "supportsTasks"
      | "instructions"
      | "prompts"
      | "resources"
      | "resourceTemplates"
    >
  > {
    if (server.transport === "openapi") {
      return { serverName: server.id, capabilities: { openapi: true } };
    }
    const targetClient = client ?? this.pool.get(server.id)?.client;
    if (!targetClient) return {};
    const info = targetClient.getServerVersion();
    const caps = targetClient.getServerCapabilities() as Record<string, unknown> | undefined;
    const instructions = targetClient.getInstructions();
    const extensions = caps?.extensions as Record<string, unknown> | undefined;
    const supportsTasks = Boolean(extensions?.["io.modelcontextprotocol/tasks"] || caps?.tasks);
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
  ): Promise<{ tools: RegisteredToolMeta[]; client?: Client }> {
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
          def: c.def,
          openApi: c,
        })),
      };
    }

    const pooled = await this.getOrConnectPooled(server, userId);
    const client = pooled.client;
    const listed = await client.listTools(undefined, { timeout: timeoutMs });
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

      out.push({
        serverId: server.id,
        rawName: t.name,
        def: {
          name: namespaced,
          description: t.description ?? `MCP tool ${t.name} from ${server.id}`,
          inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
            type: "object",
            properties: {},
          },
          isWrite: risk.isWrite,
          riskLevel: risk.riskLevel,
          requiresApproval: risk.requiresApproval,
          ...(taskSupport ? { taskSupport } : {}),
        },
      });
    }
    return { tools: out, client };
  }

  private async getOrConnectPooled(
    server: McpServerConfig,
    userId?: string,
  ): Promise<PooledClient> {
    const auth = server.credentialRef
      ? await this.opts.resolveAuth?.(server.credentialRef, { serviceType: "mcp", userId })
      : null;

    // Shared credentials share one pooled connection per server; personal credentials isolate per user.
    const poolKey = auth?.isPersonal && userId ? `${server.id}::${userId}` : server.id;
    const signature = JSON.stringify(server);
    const existing = this.pool.get(poolKey);
    if (existing && existing.signature === signature) {
      return existing;
    }
    if (existing) {
      if (existing.keepAliveTimer) clearInterval(existing.keepAliveTimer);
      await existing.client.close().catch(() => {});
      this.pool.delete(poolKey);
    }

    const tasksExt = new TasksClientExtension();
    const client = new Client(
      { name: "nango", version: "0.2.0" },
      {
        versionNegotiation: { mode: "auto" },
        extensions: [tasksExt],
      },
    );

    if (server.transport === "stdio") {
      if (!server.command) {
        throw new NangoError("INVALID_STATE", `MCP stdio server '${server.id}' missing command`);
      }
      const env = { ...buildSafeChildEnv(), ...(auth?.env ?? {}) };
      const transport = new StdioClientTransport({
        command: server.command,
        args: server.args ?? [],
        env,
      });
      await client.connect(transport);
      const entry: PooledClient = { client, tasksExt, signature };
      this.pool.set(poolKey, entry);
      return entry;
    }

    if (!server.url) {
      throw new NangoError(
        "INVALID_STATE",
        `MCP Streamable HTTP server '${server.id}' missing url`,
      );
    }
    const targetUrl = assertSafeOutboundUrl(server.url);
    const baseFetch = this.opts.fetchImpl ?? fetch;
    const dynamicFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const latest = server.credentialRef
        ? await this.opts.resolveAuth?.(server.credentialRef, { serviceType: "mcp", userId })
        : null;
      const urlObj = new URL(typeof input === "string" ? input : input.toString());
      for (const [k, v] of Object.entries(latest?.queryParams ?? {})) {
        urlObj.searchParams.set(k, v);
      }
      const merged = new Headers(init?.headers);
      for (const [k, v] of Object.entries(latest?.headers ?? {})) {
        merged.set(k, v);
      }
      return baseFetch(urlObj, { ...init, headers: merged });
    };

    const transport = new StreamableHTTPClientTransport(targetUrl, {
      requestInit: { headers: server.headers ?? {} },
      fetch: dynamicFetch,
    });
    await client.connect(transport);

    let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
    const keepAliveSec = Math.min(600, Math.max(0, this.opts.getTimeouts?.().keepAliveSec ?? 0));
    if (keepAliveSec > 0) {
      keepAliveTimer = setInterval(() => {
        void client.ping().catch(() => {
          // Drop broken pooled connection so next call reconnects cleanly.
          if (keepAliveTimer) clearInterval(keepAliveTimer);
          this.pool.delete(poolKey);
        });
      }, keepAliveSec * 1000);
      keepAliveTimer.unref();
    }

    const entry: PooledClient = {
      client,
      tasksExt,
      signature,
      keepAliveTimer,
    };
    this.pool.set(poolKey, entry);
    return entry;
  }
}
