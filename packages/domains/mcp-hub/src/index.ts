// MCP Hub ToolProvider: stdio / Streamable HTTP connection pool, <prefix>_<tool> isolation,
// credentialRef secret injection, and MCP annotation-based write risk classification.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  NangoError,
  type CapabilityGrant,
  type McpServerConfig,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";

export interface ResolvedMcpCredential {
  secret: string;
  headerName?: string;
  envName?: string;
}

export interface McpHubOptions {
  getServers: () => readonly McpServerConfig[];
  resolveCredential?: (ref: string) => ResolvedMcpCredential | null;
  getTimeouts?: () => { discoverySec: number; executionSec: number };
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
}

export function namespaceMcpTool(prefix: string, rawToolName: string): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_]/g, "_").replace(/_+/g, "_");
  return `${cleanPrefix}_${rawToolName}`.slice(0, 64);
}

export function classifyMcpToolWrite(annotations?: {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}): boolean {
  if (annotations?.destructiveHint === true) return true;
  if (annotations?.readOnlyHint === false) return true;
  return false;
}

export class McpHubToolProvider implements ToolProvider {
  readonly namespace = "mcp";
  private readonly opts: McpHubOptions;
  private readonly pool = new Map<string, PooledClient>();
  private readonly toolMap = new Map<string, { serverId: string; rawName: string }>();

  constructor(opts: McpHubOptions) {
    this.opts = opts;
  }

  async listTools(_caps: CapabilityGrant): Promise<ToolDefinition[]> {
    const servers = this.opts.getServers().filter((s) => s.enabled);
    const results: ToolDefinition[] = [];
    const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };

    for (const server of servers) {
      try {
        const client = await this.getOrConnect(server);
        const listed = await client.listTools(undefined, {
          timeout: timeouts.discoverySec * 1000,
        });
        const prefix = server.prefix ?? server.id;
        for (const t of listed.tools) {
          const namespaced = namespaceMcpTool(prefix, t.name);
          this.toolMap.set(namespaced, { serverId: server.id, rawName: t.name });
          results.push({
            name: namespaced,
            description: t.description ?? `MCP tool ${t.name} from ${server.id}`,
            inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
              type: "object",
              properties: {},
            },
            isWrite: classifyMcpToolWrite(
              t.annotations as { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined,
            ),
          });
        }
      } catch {
        // Degrade gracefully if one MCP server is offline so other servers still load.
      }
    }

    return results;
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    const mapping = this.toolMap.get(toolName);
    if (!mapping) {
      throw new NangoError("NOT_FOUND", `Unknown MCP tool: ${toolName}`);
    }
    const server = this.opts.getServers().find((s) => s.id === mapping.serverId && s.enabled);
    if (!server) {
      throw new NangoError("NOT_FOUND", `MCP server '${mapping.serverId}' is unavailable`);
    }
    const client = await this.getOrConnect(server);
    const timeouts = this.opts.getTimeouts?.() ?? { discoverySec: 10, executionSec: 60 };
    const result = await client.callTool(
      {
        name: mapping.rawName,
        arguments: (args && typeof args === "object" ? args : {}) as Record<string, unknown>,
      },
      undefined,
      { timeout: timeouts.executionSec * 1000, signal: ctx.signal },
    );
    return result;
  }

  async closeAll(): Promise<void> {
    const entries = [...this.pool.values()];
    this.pool.clear();
    this.toolMap.clear();
    await Promise.allSettled(entries.map((e) => e.client.close()));
  }

  private async getOrConnect(server: McpServerConfig): Promise<Client> {
    const signature = JSON.stringify(server);
    const existing = this.pool.get(server.id);
    if (existing && existing.signature === signature) {
      return existing.client;
    }
    if (existing) {
      await existing.client.close().catch(() => {});
      this.pool.delete(server.id);
    }

    const cred = server.credentialRef
      ? (this.opts.resolveCredential?.(server.credentialRef) ?? null)
      : null;

    const client = new Client({ name: "nango", version: "0.1.0" });

    if (server.transport === "stdio") {
      if (!server.command) {
        throw new NangoError("INVALID_STATE", `MCP stdio server '${server.id}' missing command`);
      }
      const env = buildSafeChildEnv();
      if (cred) {
        env[cred.envName ?? "MCP_API_KEY"] = cred.secret;
      }
      const transport = new StdioClientTransport({
        command: server.command,
        args: server.args ?? [],
        env,
      });
      await client.connect(transport);
    } else {
      if (!server.url) {
        throw new NangoError(
          "INVALID_STATE",
          `MCP Streamable HTTP server '${server.id}' missing url`,
        );
      }
      const headers: Record<string, string> = { ...(server.headers ?? {}) };
      if (cred) {
        const headerName = cred.headerName ?? "Authorization";
        headers[headerName] = cred.headerName ? cred.secret : `Bearer ${cred.secret}`;
      }
      const transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers },
      });
      await client.connect(transport);
    }

    this.pool.set(server.id, { client, signature });
    return client;
  }
}
