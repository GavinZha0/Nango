import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient, type Skill as McpSkill } from "@modelcontextprotocol/client/ext/skills";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { NangoError, type McpServerConfig } from "@nango/shared";
import { assertSafeOutboundUrl, createSafeFetch } from "@nango/kernel";

export interface ResolvedMcpAuth {
  headers: Record<string, string>;
  queryParams: Record<string, string>;
  env: Record<string, string>;
  isPersonal?: boolean;
}

export interface PooledClient {
  client: Client;
  tasksExt: TasksClientExtension;
  skillsClient: SkillsClient;
  skillsCache: Map<string, McpSkill>;
  signature: string;
  keepAliveTimer?: ReturnType<typeof setInterval>;
}

export interface McpConnectionPoolOptions {
  resolveAuth?: (
    ref: string,
    opts?: { serviceType: "mcp" | "openapi"; userId?: string },
  ) => Promise<ResolvedMcpAuth | null> | ResolvedMcpAuth | null;
  getKeepAliveSec?: () => number;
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

export class McpConnectionPool {
  private readonly pool = new Map<string, PooledClient>();
  private readonly opts: McpConnectionPoolOptions;

  constructor(opts: McpConnectionPoolOptions) {
    this.opts = opts;
  }

  get(key: string): PooledClient | undefined {
    return this.pool.get(key);
  }

  keys(): IterableIterator<string> {
    return this.pool.keys();
  }

  async getOrConnect(
    server: McpServerConfig,
    userId?: string,
    forceReconnect = false,
  ): Promise<PooledClient> {
    const auth = server.credentialRef
      ? await this.opts.resolveAuth?.(server.credentialRef, { serviceType: "mcp", userId })
      : null;

    // Shared credentials share one pooled connection per server; personal credentials isolate per user.
    const poolKey = auth?.isPersonal && userId ? `${server.id}::${userId}` : server.id;
    const signature = JSON.stringify(server);
    const existing = this.pool.get(poolKey);
    if (!forceReconnect && existing && existing.signature === signature) {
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
      const entry: PooledClient = {
        client,
        tasksExt,
        skillsClient: new SkillsClient(client, { skipInvalid: true }),
        skillsCache: new Map(),
        signature,
      };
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
    const baseFetch = createSafeFetch(
      this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl, skipDnsCheck: true } : undefined,
    );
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
    const keepAliveSec = Math.min(600, Math.max(0, this.opts.getKeepAliveSec?.() ?? 0));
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
      skillsClient: new SkillsClient(client, { skipInvalid: true }),
      skillsCache: new Map(),
      signature,
      keepAliveTimer,
    };
    this.pool.set(poolKey, entry);
    return entry;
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
    await Promise.allSettled(toClose.map((e) => e.client.close()));
  }

  async closeAll(): Promise<void> {
    const entries = [...this.pool.values()];
    this.pool.clear();
    for (const e of entries) {
      if (e.keepAliveTimer) clearInterval(e.keepAliveTimer);
    }
    await Promise.allSettled(entries.map((e) => e.client.close()));
  }
}
