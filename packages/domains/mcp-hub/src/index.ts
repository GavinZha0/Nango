// MCP Hub ToolProvider: stdio / Streamable HTTP (Keep-Alive) / OpenAPI 3.0+,
// Virtual Groups, SQLite FTS5 Smart Mode (search_tools / call_tool), and live health.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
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
import { LocalToolIndex, type IndexedToolEntry } from "./tool-index.js";

export { MCP_MARKET_CATALOG, type MarketPreset } from "./market-catalog.js";
export { assertSafeOutboundUrl } from "./ssrf.js";
export { classifyHttpMethodRisk } from "./openapi-provider.js";
export { LocalToolIndex } from "./tool-index.js";

export interface ResolvedMcpAuth {
  headers: Record<string, string>;
  queryParams: Record<string, string>;
  env: Record<string, string>;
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
  instructions?: string;
  prompts?: Array<{ name: string; description?: string }>;
  resources?: Array<{ uri: string; name?: string; description?: string; mimeType?: string }>;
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
  getTimeouts?: () => { discoverySec: number; executionSec: number };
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
  signature: string;
  keepAliveTimer?: ReturnType<typeof setInterval>;
}

interface RegisteredToolMeta {
  serverId: string;
  rawName: string;
  def: ToolDefinition;
  openApi?: CompiledOpenApiTool;
}

export function namespaceMcpTool(prefix: string, rawToolName: string): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_]/g, "_").replace(/_+/g, "_");
  return `${cleanPrefix}_${rawToolName}`.slice(0, 64);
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
      const serverTools = await this.discoverServerTools(
        server,
        timeouts.discoverySec * 1000,
        userId,
      );
      for (const entry of serverTools) {
        this.toolMap.set(entry.def.name, entry);
      }
      const meta = await this.collectServerMetadata(server, timeouts.discoverySec * 1000);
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

    const allDiscovered: IndexedToolEntry[] = [];
    const grantedDefs: ToolDefinition[] = [];

    for (const server of targetServers) {
      try {
        const serverTools = await this.discoverServerTools(server, timeouts.discoverySec * 1000);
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
          : await this.collectServerMetadata(server, timeouts.discoverySec * 1000);
        this.health.set(server.id, {
          serverId: server.id,
          transport: server.transport,
          status: "connected",
          toolCount: serverTools.length,
          ...meta,
          updatedAt: new Date().toISOString(),
        });

        const directServerGrant =
          !hasExplicitScope || (caps.mcpServers?.includes(server.id) ?? false);
        const allowedFromGroup = groupToolFilter.get(server.id);

        for (const entry of serverTools) {
          this.toolMap.set(entry.def.name, entry);
          allDiscovered.push({ serverId: server.id, def: entry.def });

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

    this.index.rebuild(allDiscovered);
    this.agentAllowedTools.set(caps.agentId, new Set(grantedDefs.map((d) => d.name)));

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
      const allowed = this.agentAllowedTools.get(ctx.agentId);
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
      const allowed = this.agentAllowedTools.get(ctx.agentId);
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

    const client = await this.getOrConnect(server, ctx.userId);
    return client.callTool(
      {
        name: mapping.rawName,
        arguments: (args && typeof args === "object" ? args : {}) as Record<string, unknown>,
      },
      { timeout: timeouts.executionSec * 1000, signal: ctx.signal },
    );
  }

  async closeAll(): Promise<void> {
    const entries = [...this.pool.values()];
    this.pool.clear();
    this.toolMap.clear();
    this.index.close();
    for (const e of entries) {
      if (e.keepAliveTimer) clearInterval(e.keepAliveTimer);
    }
    await Promise.allSettled(entries.map((e) => e.client.close()));
  }

  private async collectServerMetadata(
    server: McpServerConfig,
    timeoutMs: number,
  ): Promise<
    Pick<
      ServerHealthRecord,
      | "serverName"
      | "serverVersion"
      | "protocolVersion"
      | "capabilities"
      | "instructions"
      | "prompts"
      | "resources"
    >
  > {
    if (server.transport === "openapi") {
      return { serverName: server.id, capabilities: { openapi: true } };
    }
    const pooled = this.pool.get(server.id);
    if (!pooled) return {};
    const info = pooled.client.getServerVersion();
    const caps = pooled.client.getServerCapabilities() as Record<string, unknown> | undefined;
    const instructions = pooled.client.getInstructions();
    let prompts: ServerHealthRecord["prompts"];
    let resources: ServerHealthRecord["resources"];
    if (caps?.prompts) {
      try {
        const res = await pooled.client.listPrompts(undefined, { timeout: timeoutMs });
        prompts = res.prompts.map((p) => ({ name: p.name, description: p.description }));
      } catch {
        // Optional capability
      }
    }
    if (caps?.resources) {
      try {
        const res = await pooled.client.listResources(undefined, { timeout: timeoutMs });
        resources = res.resources.map((r) => ({
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
        }));
      } catch {
        // Optional capability
      }
    }
    return {
      serverName: info?.name,
      serverVersion: info?.version,
      protocolVersion: pooled.client.getNegotiatedProtocolVersion(),
      capabilities: caps,
      instructions,
      prompts,
      resources,
    };
  }

  private async discoverServerTools(
    server: McpServerConfig,
    timeoutMs: number,
    userId?: string,
  ): Promise<RegisteredToolMeta[]> {
    const prefix = server.prefix ?? server.id;
    if (server.transport === "openapi") {
      const compiled = await loadOpenApiTools(
        server,
        prefix,
        namespaceMcpTool,
        this.opts.fetchImpl,
      );
      return compiled.map((c) => ({
        serverId: server.id,
        rawName: c.rawName,
        def: c.def,
        openApi: c,
      }));
    }

    const client = await this.getOrConnect(server, userId);
    const listed = await client.listTools(undefined, { timeout: timeoutMs });
    const disabled = new Set(server.disabledTools ?? []);
    const out: RegisteredToolMeta[] = [];

    for (const t of listed.tools) {
      const namespaced = namespaceMcpTool(prefix, t.name);
      if (disabled.has(t.name) || disabled.has(namespaced)) continue;
      const risk = classifyMcpToolWrite(
        t.annotations as { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined,
      );
      const overrideDesc =
        server.toolOverrides?.[t.name]?.description ??
        server.toolOverrides?.[namespaced]?.description;

      out.push({
        serverId: server.id,
        rawName: t.name,
        def: {
          name: namespaced,
          description: overrideDesc ?? t.description ?? `MCP tool ${t.name} from ${server.id}`,
          inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
            type: "object",
            properties: {},
          },
          isWrite: risk.isWrite,
          riskLevel: risk.riskLevel,
          requiresApproval: risk.requiresApproval,
        },
      });
    }
    return out;
  }

  private async getOrConnect(server: McpServerConfig, userId?: string): Promise<Client> {
    const signature = JSON.stringify({ server, userId: userId ?? "" });
    const existing = this.pool.get(server.id);
    if (existing && existing.signature === signature) {
      return existing.client;
    }
    if (existing) {
      if (existing.keepAliveTimer) clearInterval(existing.keepAliveTimer);
      await existing.client.close().catch(() => {});
      this.pool.delete(server.id);
    }

    const auth = server.credentialRef
      ? await this.opts.resolveAuth?.(server.credentialRef, { serviceType: "mcp", userId })
      : null;

    const client = new Client(
      { name: "nango", version: "0.2.0" },
      {
        versionNegotiation: { mode: "auto" },
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/tasks": {},
          },
        },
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
      this.pool.set(server.id, { client, signature });
      return client;
    }

    if (!server.url) {
      throw new NangoError(
        "INVALID_STATE",
        `MCP Streamable HTTP server '${server.id}' missing url`,
      );
    }
    const targetUrl = assertSafeOutboundUrl(server.url);
    for (const [k, v] of Object.entries(auth?.queryParams ?? {})) {
      targetUrl.searchParams.set(k, v);
    }
    const headers: Record<string, string> = {
      ...(server.headers ?? {}),
      ...(auth?.headers ?? {}),
    };
    const transport = new StreamableHTTPClientTransport(targetUrl, {
      requestInit: { headers },
    });
    await client.connect(transport);

    let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
    if (server.keepAliveIntervalSec) {
      keepAliveTimer = setInterval(() => {
        void client.ping().catch(() => {
          // Drop broken pooled connection so next call reconnects cleanly.
          if (keepAliveTimer) clearInterval(keepAliveTimer);
          this.pool.delete(server.id);
        });
      }, server.keepAliveIntervalSec * 1000);
      keepAliveTimer.unref();
    }

    this.pool.set(server.id, {
      client,
      signature,
      keepAliveTimer,
    });
    return client;
  }
}
