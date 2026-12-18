/**
 * Graceful MCP client providers for Built-in agents.
 *
 * Wraps each discovered MCP tool as a Vercel AI SDK `dynamicTool` so
 * CopilotKit's `mcpClients` integration can spread them into
 * `streamText.tools`.
 *
 * Uses `@modelcontextprotocol/client` (v2) for the upstream MCP
 * connection. CopilotKit consumes only the `MCPClientProvider`
 * interface (`tools()` → `ToolSet`) and is agnostic to the underlying
 * SDK version — do NOT swap to `@ai-sdk/mcp`: its 1.x line mutates
 * `transport.protocolVersion` directly, which the MCP SDK forbids
 * (getter-only), and its 2.x line requires ai-sdk v4.
 *
 * See docs/builtin-runtime.md.
 */

import "server-only";

import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type ClientCapabilities,
  type Transport,
} from "@modelcontextprotocol/client";
import {
  resultFromTaskOutcome,
  toolDeclarationFromMcpTool,
  type TaskEnabledSession,
  type ToolDeclaration,
  type ToolDeclarationProvider,
  type ToolExecution,
} from "@modelcontextprotocol/ext-tasks/client";
import type { JsonValue } from "@modelcontextprotocol/ext-tasks/core";

import { normalizeAndDeduplicateMcpResult } from "@/lib/mcp/tool-result-utils";
import { createStdioTransport } from "@/lib/mcp/stdio-spawn.server";
import {
  createTaskSession,
  hasServerTasksCapability,
} from "@/lib/mcp/tasks-client.server";
import {
  MCP_TOOL_ANNOTATIONS,
  type McpToolAnnotations,
} from "@/lib/mcp/tool-namespace";
import { dynamicTool, jsonSchema } from "ai";
import type { MCPClientProvider } from "@/lib/copilot/index.server";

import { getConfig, getConfigMs } from "@/lib/config";
import { childLogger } from "@/lib/observability/logger";

const DEFAULT_DISCOVERY_TIMEOUT_S = 10;
/** Timeout for stdio MCP discovery (allows first-run npx/uvx downloads). */
export const MCP_STDIO_DISCOVERY_TIMEOUT_MS = 120_000;
const DEFAULT_EXECUTION_TIMEOUT_S = 60;
const DEFAULT_TASK_TIMEOUT_S = 600;
const TASK_CANCEL_TIMEOUT_MS = 3_000;

const BUILTIN_CLIENT_INFO = {
  name: "nango-builtin-runtime",
  version: "1.0.0",
} as const;

// SECURITY: only advertise capabilities this runtime handles (tasks extension).
// Omitting sampling/elicitation/roots prevents upstream servers from sending
// unhandled reverse requests instead of taking their fallback path.
const BUILTIN_CLIENT_CAPABILITIES: ClientCapabilities = {
  extensions: {
    "io.modelcontextprotocol/tasks": {},
  },
};

export interface GracefulMcpProviderConfig {
  /** Server display name used in log lines. */
  label: string;
  type: "sse" | "http" | "stdio";
  url?: string;
  /** Headers to attach to the upstream connection (sse/http). */
  headers?: Record<string, string>;
  /** Executable command when type === "stdio". */
  command?: string;
  /** Command arguments when type === "stdio". */
  args?: string[];
  /** Environment variables when type === "stdio". */
  env?: Record<string, string>;
  /** Working directory when type === "stdio". */
  cwd?: string;
  /** Optional pre-built transport (for unit tests via InMemoryTransport). */
  transport?: Transport;
}

/**
 * QUIRK: opaque `Record<string, unknown>` instead of `ToolSet` because
 * the strict `ToolSet` type imported by CopilotKit's `MCPClientProvider`
 * lives in a copy of the `ai` package that may not be the same version
 * as the one we import `dynamicTool` from. Runtime shape is identical;
 * the type-system incompatibility is purely structural and resolved
 * with a single cast at the CopilotKit boundary in `tools()`.
 */
type RawToolSet = Record<string, unknown>;

/**
 * Discovery / connection state observable to callers without forcing
 * an `await provider.tools()`. Callers (dispatch layer) read this on
 * every borrow to surface degradation events.
 */
export type GracefulMcpProviderHealth =
  | "warming-up"           // initial state; discovery still in flight
  | "ready"                // discovery succeeded; tools available
  | "discovery-failed"     // connect or listTools threw
  | "discovery-timed-out"; // exceeded mcp.discovery_timeout

export interface GracefulMcpProvider extends MCPClientProvider {
  /** Release the underlying MCP client. Idempotent. */
  close(): Promise<void>;
  /** Human-readable MCP server name (mirror of {@link McpServerConfig.label}).
   *  Exposed so callers — e.g. `dispatch/builtin.ts::recordDegradation` —
   *  can write a `refName` next to the `mcpServerId` ref without
   *  re-querying the DB. */
  readonly label: string;
  /** Current discovery state. Stable across calls — `tools()` does not mutate it. */
  readonly health: GracefulMcpProviderHealth;
  /** Reason text when {@link health} is a failure state, otherwise null. */
  readonly lastErrorMessage: string | null;
}

/**
 * Build a graceful MCPClientProvider. Discovery is kicked off
 * immediately in the background; the first chat call awaits whichever
 * arrives first (cached tools, warmup completion, or — on timeout —
 * an empty set).
 */
export function createGracefulMcpProvider(
  cfg: GracefulMcpProviderConfig,
): GracefulMcpProvider {
  const log = childLogger({ component: "mcp-provider", label: cfg.label });
  let cachedTools: RawToolSet | null = null;
  let client: Client | null = null;
  let taskSession: TaskEnabledSession | null = null;
  let closed = false;
  let health: GracefulMcpProviderHealth = "warming-up";
  let lastErrorMessage: string | null = null;

  // CONTRACT: `connectionPromise` must be retained so it can be
  // awaited / cleaned up by the timeout branch — see comment below.
  const connectionPromise = connectAndList(cfg);
  const discoveryTimeoutMs =
    cfg.type === "stdio"
      ? MCP_STDIO_DISCOVERY_TIMEOUT_MS
      : getConfigMs("mcp.discovery_timeout", DEFAULT_DISCOVERY_TIMEOUT_S);
  const warmup: Promise<void> = (async () => {
    try {
      const result = await Promise.race([
        connectionPromise,
        timeout(discoveryTimeoutMs),
      ]);
      if (result === TIMEOUT) {
        health = "discovery-timed-out";
        lastErrorMessage = "tool discovery exceeded configured timeout";
        log.error(
          {
            event: "mcp_discovery_timed_out",
            url: cfg.url,
            transport: cfg.type,
          },
          "MCP tool discovery timed out; agent will run without these tools",
        );
        cachedTools = {};
        // SECURITY: prevent resource leak when the connection settles
        // AFTER the race timed out. The MCP transport keeps the
        // socket / SSE handle alive in `result.client` even though
        // nothing else references it — without this cleanup that
        // handle stays open until the peer times out, which can
        // accumulate file descriptors over time. `then` swallows
        // both connect success (close it) and connect failure
        // (handled by connectAndList's own catch).
        connectionPromise
          .then((late) => {
            late.client.close().catch(() => { /* ignore close errors */ });
          })
          .catch(() => { /* connectAndList rejected — nothing to clean up */ });
        return;
      }
      // QUIRK: closed during warmup — release the client we just opened.
      if (closed) {
        try { await result.client.close(); } catch { /* ignore */ }
        return;
      }
      client = result.client;
      if (shouldUseTaskSession(result.client, result.tools)) {
        // QUIRK: ext-tasks tracks adapted Client instances in a WeakSet, so one
        // long-lived TaskEnabledSession is bound to this pooled Client and torn
        // down in close() before client.close().
        taskSession = createTaskSession(
          result.client,
          BUILTIN_CLIENT_INFO,
          BUILTIN_CLIENT_CAPABILITIES,
          `nango-builtin-${cfg.label}`,
          {
            tools: buildToolDeclarationProvider(result.tools),
            onError: (err) => {
              log.warn(
                { event: "mcp_task_session_error", error: err.message },
                "MCP task session background error",
              );
            },
          },
        );
      }
      cachedTools = wrapTools(result.tools, result.client, taskSession, log);
      health = "ready";
      log.info(
        {
          event: "mcp_discovery_ready",
          url: cfg.url,
          transport: cfg.type,
          toolCount: result.tools.length,
          tasksEnabled: taskSession !== null,
        },
        "MCP tool discovery completed",
      );
    } catch (err) {
      health = "discovery-failed";
      lastErrorMessage = err instanceof Error ? err.message : String(err);
      log.warn(
        {
          event: "mcp_discovery_failed",
          url: cfg.url,
          transport: cfg.type,
          error: lastErrorMessage,
        },
        "MCP tool discovery failed; agent will run without these tools",
      );
      cachedTools = {};
    }
  })();

  return {
    // QUIRK: `as never` bridges the structurally-identical-but-
    // nominally-different `ToolSet` types between `ai` versions.
    async tools() {
      if (cachedTools) return cachedTools as never;
      await warmup;
      return (cachedTools ?? {}) as never;
    },
    async close(): Promise<void> {
      closed = true;
      if (taskSession) {
        const sessionToClose = taskSession;
        taskSession = null;
        try {
          await sessionToClose.close();
        } catch {
          /* ignore close errors */
        }
      }
      if (client) {
        const clientToClose = client;
        client = null;
        try {
          await clientToClose.close();
        } catch {
          /* ignore close errors */
        }
      }
    },
    get label(): string {
      return cfg.label;
    },
    get health(): GracefulMcpProviderHealth {
      return health;
    },
    get lastErrorMessage(): string | null {
      return lastErrorMessage;
    },
  };
}

// Internals

const TIMEOUT = Symbol("mcp-warmup-timeout");

/** Subset of `client.listTools()` result we actually use. */
interface RawMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  execution?: {
    taskSupport?: "forbidden" | "optional" | "required";
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/**
 * Connect and list. Pure procedural connect + listTools using the
 * official SDK — no protocolVersion mutation, no proxy layer.
 */
async function connectAndList(
  cfg: GracefulMcpProviderConfig,
): Promise<{ client: Client; tools: readonly RawMcpTool[] }> {
  const transport: Transport =
    cfg.transport ??
    (cfg.type === "stdio"
      ? createStdioTransport({
          label: cfg.label,
          command: cfg.command ?? "",
          args: cfg.args,
          env: cfg.env,
          cwd: cfg.cwd,
        })
      : cfg.type === "sse"
        ? new SSEClientTransport(new URL(cfg.url ?? ""), {
            requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
          })
        : new StreamableHTTPClientTransport(new URL(cfg.url ?? ""), {
            requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
          }));

  const negotiationMode = getConfig("mcp.version_negotiation", "auto");
  const client = new Client(BUILTIN_CLIENT_INFO, {
    versionNegotiation: { mode: negotiationMode as "auto" | "legacy" },
    capabilities: BUILTIN_CLIENT_CAPABILITIES,
  });
  await client.connect(transport);
  try {
    const result = await client.listTools();
    return { client, tools: (result.tools ?? []) as readonly RawMcpTool[] };
  } catch (err) {
    // Discovery threw after connect — close the socket we just opened.
    try { await client.close(); } catch { /* ignore */ }
    throw err;
  }
}

function timeout(ms: number): Promise<typeof TIMEOUT> {
  return new Promise((resolve) => setTimeout(() => resolve(TIMEOUT), ms));
}

function shouldUseTaskSession(
  client: Client,
  tools: readonly RawMcpTool[],
): boolean {
  const serverCaps = client.getServerCapabilities?.() as
    | Record<string, unknown>
    | undefined;
  if (hasServerTasksCapability(serverCaps)) {
    return true;
  }
  return tools.some(
    (t) =>
      t.execution?.taskSupport === "optional" ||
      t.execution?.taskSupport === "required",
  );
}

function buildToolDeclarationProvider(
  rawTools: readonly RawMcpTool[],
): ToolDeclarationProvider {
  const byName = new Map<string, ToolDeclaration>();
  for (const raw of rawTools) {
    if (!raw?.name) continue;
    try {
      const decl = toolDeclarationFromMcpTool({
        ...raw,
        inputSchema: {
          type: "object" as const,
          ...(raw.inputSchema ?? { properties: {} }),
        },
      } as Parameters<typeof toolDeclarationFromMcpTool>[0]);
      byName.set(raw.name, decl);
    } catch {
      // Skip non-JSON-serializable custom tool metadata; ext-tasks handles absence cleanly.
    }
  }
  return {
    currentTool: (name: string) => byName.get(name),
  };
}

async function cancelTaskBestEffort(
  execution: Pick<ToolExecution<unknown>, "cancel"> & {
    handle?: { taskId: string };
  },
  toolName: string,
  log: ReturnType<typeof childLogger>,
): Promise<void> {
  try {
    await execution.cancel(AbortSignal.timeout(TASK_CANCEL_TIMEOUT_MS));
    log.info(
      {
        event: "mcp_task_cancelled",
        toolName,
        taskId: execution.handle?.taskId,
      },
      "Sent best-effort cancellation for aborted MCP task",
    );
  } catch (err) {
    log.debug(
      {
        event: "mcp_task_cancel_failed",
        toolName,
        taskId: execution.handle?.taskId,
        error: err instanceof Error ? err.message : String(err),
      },
      "Best-effort MCP task cancellation did not complete",
    );
  }
}

/**
 * Convert each MCP tool definition into a Vercel AI SDK `dynamicTool`
 * — the shape CopilotKit's `mcpClients` flow spreads into
 * `streamText.tools`. Uses `dynamicTool` (not `tool`) because the
 * parameters schema is runtime JSON Schema from the MCP server, not
 * a compile-time Zod / Standard Schema.
 *
 * When the upstream server supports MCP tasks (V1 `capabilities.tasks`
 * or V2 `2026-07-28` `io.modelcontextprotocol/tasks`), execution routes
 * through the pooled `TaskEnabledSession` (`preference: "allow"`) so
 * both immediate results and polled async tasks settle transparently
 * with cooperative cancellation on abort or `mcp.task_timeout`.
 */
function wrapTools(
  rawTools: readonly RawMcpTool[],
  client: Client,
  taskSession: TaskEnabledSession | null,
  log: ReturnType<typeof childLogger>,
): RawToolSet {
  const wrapped: RawToolSet = {};
  for (const raw of rawTools) {
    if (!raw?.name) continue;
    const baseTool = dynamicTool({
      description: raw.description ?? "",
      inputSchema: jsonSchema({
        ...(raw.inputSchema ?? { type: "object", properties: {} }),
        // SECURITY: MCP servers occasionally allow undeclared args;
        // force strict so the LLM only sends what the schema permits.
        additionalProperties: false,
      } as Record<string, unknown>),
      execute: async (args: unknown, options?: unknown) => {
        const execOpts = options as
          | {
              timeoutMs?: number;
              taskTimeoutMs?: number;
              abortSignal?: AbortSignal;
            }
          | undefined;
        const requestTimeoutMs =
          execOpts?.timeoutMs ??
          getConfigMs("mcp.execution_timeout", DEFAULT_EXECUTION_TIMEOUT_S);
        const callerSignal = execOpts?.abortSignal;

        if (!taskSession) {
          const result = await client.callTool(
            {
              name: raw.name,
              arguments: (args ?? {}) as Record<string, unknown>,
            },
            {
              timeout: requestTimeoutMs,
              ...(callerSignal ? { signal: callerSignal } : {}),
            },
          );
          return normalizeAndDeduplicateMcpResult(result, { parseForUi: false });
        }

        const taskTimeoutMs =
          execOpts?.taskTimeoutMs ??
          getConfigMs("mcp.task_timeout", DEFAULT_TASK_TIMEOUT_S);
        const timeoutCtrl = new AbortController();
        const timer = setTimeout(() => {
          timeoutCtrl.abort(
            new Error(
              `MCP task "${raw.name}" timed out after ${Math.round(taskTimeoutMs / 1000)}s`,
            ),
          );
        }, taskTimeoutMs);
        const combinedSignal = callerSignal
          ? AbortSignal.any([callerSignal, timeoutCtrl.signal])
          : timeoutCtrl.signal;

        try {
          const execution = await taskSession.callTool(
            raw.name,
            (args ?? {}) as Record<string, JsonValue>,
            {
              requestTimeoutMs,
              signal: combinedSignal,
              task: { preference: "allow" },
            },
          );

          if (execution.kind === "task") {
            log.info(
              {
                event: "mcp_task_started",
                toolName: raw.name,
                taskId: execution.handle.taskId,
              },
              "MCP tool returned async task; waiting for settlement",
            );
          }

          let settlement;
          try {
            settlement = await execution.settle({ signal: combinedSignal });
          } catch (err) {
            if (execution.kind === "task" && combinedSignal.aborted) {
              await cancelTaskBestEffort(execution, raw.name, log);
            }
            throw err;
          }

          if (
            execution.kind === "task" &&
            settlement.outcome.status !== "completed" &&
            combinedSignal.aborted
          ) {
            await cancelTaskBestEffort(execution, raw.name, log);
          }

          const result = resultFromTaskOutcome(settlement.outcome);
          return normalizeAndDeduplicateMcpResult(result, { parseForUi: false });
        } finally {
          clearTimeout(timer);
        }
      },
    });
    Object.assign(baseTool, {
      name: raw.name,
      ...(raw.annotations ? { [MCP_TOOL_ANNOTATIONS]: raw.annotations } : {}),
    });
    wrapped[raw.name] = baseTool;
  }
  return wrapped;
}
