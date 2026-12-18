/**
 * Unit tests for src/lib/mcp/client-providers.ts — Built-in Agent MCP runtime
 * including V2 (2026-07-28) and V1 async task execution, concurrent sync+async
 * tool settlement, preference:"allow" semantics, timeout/abort cancellation,
 * and plain legacy server fallback.
 *
 * Uses REAL `@modelcontextprotocol/client` + REAL `@modelcontextprotocol/ext-tasks`
 * over `InMemoryTransport` so wire negotiation, framing, polling, and cleanup
 * are exercised end-to-end without mocking SDK internals.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport, type JSONRPCMessage } from "@modelcontextprotocol/client";

const mockConfig: Record<string, string> = {};
vi.mock("@/lib/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config")>();
  const getConfig = (key: string, defaultValue: string): string =>
    mockConfig[key] ?? defaultValue;
  const getConfigNumber = (key: string, defaultValue: number): number => {
    const raw = mockConfig[key];
    const parsed = raw === undefined ? Number.NaN : Number(raw);
    return Number.isFinite(parsed) ? parsed : defaultValue;
  };
  return {
    ...actual,
    getConfig,
    getConfigNumber,
    getConfigMs: (key: string, defaultSeconds: number) =>
      getConfigNumber(key, defaultSeconds) * 1000,
  };
});

import {
  createGracefulMcpProvider,
  type GracefulMcpProvider,
} from "@/lib/mcp/client-providers";

type JsonRecord = Record<string, unknown>;
type WrappedTool = {
  execute: (args: unknown, options?: unknown) => Promise<unknown>;
};

const NOW_ISO = "2026-07-28T00:00:00.000Z";
const V2_VERSION = "2026-07-28";
const V1_VERSION = "2025-11-25";

interface FakeServerHarness {
  clientTransport: InMemoryTransport;
  received: JsonRecord[];
}

function createFakeMcpServer(
  onRequest: (msg: JsonRecord) => JsonRecord | Promise<JsonRecord>,
): FakeServerHarness {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const received: JsonRecord[] = [];

  serverTransport.onmessage = (message: JSONRPCMessage) => {
    const msg = message as unknown as JsonRecord;
    if (typeof msg.method !== "string" || msg.id === undefined) return;
    received.push(msg);

    Promise.resolve(onRequest(msg))
      .then((body) =>
        serverTransport.send({
          jsonrpc: "2.0",
          id: msg.id,
          ...body,
        } as unknown as JSONRPCMessage),
      )
      .catch((err) =>
        serverTransport.send({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
        } as unknown as JSONRPCMessage),
      );
  };
  void serverTransport.start();

  return { clientTransport, received };
}

describe("createGracefulMcpProvider — MCP async tasks", () => {
  const openProviders: GracefulMcpProvider[] = [];

  beforeEach(() => {
    for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  });

  afterEach(async () => {
    while (openProviders.length > 0) {
      await openProviders.pop()!.close();
    }
  });

  it("handles V2 (2026-07-28) immediate and async task tools concurrently without blocking", async () => {
    mockConfig["mcp.version_negotiation"] = "auto";
    let pollCount = 0;

    const { clientTransport, received } = createFakeMcpServer((msg) => {
      if (msg.method === "server/discover") {
        return {
          result: {
            resultType: "complete",
            supportedVersions: [V2_VERSION],
            ttlMs: 0,
            cacheScope: "private",
            capabilities: {
              tools: {},
              extensions: { "io.modelcontextprotocol/tasks": {} },
            },
            _meta: {
              "io.modelcontextprotocol/serverInfo": { name: "fake-v2", version: "1.0.0" },
            },
          },
        };
      }
      if (msg.method === "tools/list") {
        return {
          result: {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: [
              {
                name: "slow_task",
                description: "Long async task",
                inputSchema: { type: "object", properties: {} },
              },
              {
                name: "fast_sync",
                description: "Fast immediate tool",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          },
        };
      }
      if (msg.method === "tools/call") {
        const params = (msg.params ?? {}) as JsonRecord;
        if (params.name === "fast_sync") {
          return {
            result: {
              resultType: "complete",
              content: [{ type: "text", text: "fast-ok" }],
            },
          };
        }
        if (params.name === "slow_task") {
          return {
            result: {
              resultType: "task",
              taskId: "v2-task-1",
              status: "working",
              createdAt: NOW_ISO,
              lastUpdatedAt: NOW_ISO,
              ttlMs: 60_000,
              pollIntervalMs: 25,
            },
          };
        }
      }
      if (msg.method === "tasks/get") {
        pollCount += 1;
        if (pollCount < 3) {
          return {
            result: {
              resultType: "complete",
              taskId: "v2-task-1",
              status: "working",
              statusMessage: `step ${pollCount}`,
              createdAt: NOW_ISO,
              lastUpdatedAt: NOW_ISO,
              ttlMs: 60_000,
              pollIntervalMs: 25,
            },
          };
        }
        return {
          result: {
            resultType: "complete",
            taskId: "v2-task-1",
            status: "completed",
            createdAt: NOW_ISO,
            lastUpdatedAt: NOW_ISO,
            ttlMs: 60_000,
            result: {
              resultType: "complete",
              content: [{ type: "text", text: "task-done" }],
            },
          },
        };
      }
      return { error: { code: -32601, message: `Unhandled: ${String(msg.method)}` } };
    });

    const provider = createGracefulMcpProvider({
      label: "v2-test",
      type: "http",
      transport: clientTransport,
    });
    openProviders.push(provider);

    const tools = (await provider.tools()) as unknown as Record<string, WrappedTool>;
    expect(provider.lastErrorMessage).toBeNull();
    expect(provider.health).toBe("ready");

    const completionOrder: string[] = [];
    const [taskRes, syncRes] = await Promise.all([
      tools.slow_task.execute({}).then((res) => {
        completionOrder.push("slow_task");
        return res;
      }),
      tools.fast_sync.execute({}).then((res) => {
        completionOrder.push("fast_sync");
        return res;
      }),
    ]);

    // Fast immediate tool must settle BEFORE the polled async task completes.
    expect(completionOrder).toEqual(["fast_sync", "slow_task"]);
    expect(syncRes).toEqual(
      expect.objectContaining({ content: [{ type: "text", text: "fast-ok" }] }),
    );
    expect(taskRes).toEqual(
      expect.objectContaining({ content: [{ type: "text", text: "task-done" }] }),
    );
    expect(pollCount).toBe(3);

    // Verify V2 client capabilities advertised the tasks extension on tools/call framing.
    const slowCall = received.find(
      (m) => m.method === "tools/call" && (m.params as JsonRecord)?.name === "slow_task",
    );
    const meta = (slowCall?.params as JsonRecord)?._meta as JsonRecord | undefined;
    const caps = meta?.["io.modelcontextprotocol/clientCapabilities"] as JsonRecord | undefined;
    expect((caps?.extensions as JsonRecord)?.["io.modelcontextprotocol/tasks"]).toEqual({});
  });

  it("respects preference:'allow' on V1 servers (task for required, immediate for optional)", async () => {
    mockConfig["mcp.version_negotiation"] = "legacy";
    let v1Polls = 0;

    const { clientTransport, received } = createFakeMcpServer((msg) => {
      if (msg.method === "initialize") {
        return {
          result: {
            protocolVersion: V1_VERSION,
            serverInfo: { name: "fake-v1", version: "1.0.0" },
            capabilities: {
              tools: {},
              tasks: {
                list: {},
                cancel: {},
                requests: { tools: { call: {} } },
              },
            },
          },
        };
      }
      if (msg.method === "tools/list") {
        return {
          result: {
            tools: [
              {
                name: "req_task",
                description: "Requires task",
                inputSchema: { type: "object", properties: {} },
                execution: { taskSupport: "required" },
              },
              {
                name: "opt_tool",
                description: "Optional task",
                inputSchema: { type: "object", properties: {} },
                execution: { taskSupport: "optional" },
              },
            ],
          },
        };
      }
      if (msg.method === "tools/call") {
        const params = (msg.params ?? {}) as JsonRecord;
        if (params.name === "req_task") {
          return {
            result: {
              task: {
                taskId: "v1-task-1",
                status: "working",
                createdAt: NOW_ISO,
                lastUpdatedAt: NOW_ISO,
                ttl: 60_000,
                pollInterval: 15,
              },
            },
          };
        }
        return {
          result: {
            content: [{ type: "text", text: "opt-immediate" }],
          },
        };
      }
      if (msg.method === "tasks/get") {
        v1Polls += 1;
        return {
          result: {
            taskId: "v1-task-1",
            status: v1Polls >= 2 ? "completed" : "working",
            createdAt: NOW_ISO,
            lastUpdatedAt: NOW_ISO,
            ttl: 60_000,
            pollInterval: 15,
          },
        };
      }
      if (msg.method === "tasks/result") {
        return {
          result: {
            content: [{ type: "text", text: "v1-task-done" }],
          },
        };
      }
      return { error: { code: -32601, message: `Unhandled: ${String(msg.method)}` } };
    });

    const provider = createGracefulMcpProvider({
      label: "v1-test",
      type: "http",
      transport: clientTransport,
    });
    openProviders.push(provider);

    const tools = (await provider.tools()) as unknown as Record<string, WrappedTool>;
    const optRes = await tools.opt_tool.execute({});
    const reqRes = await tools.req_task.execute({});

    expect(optRes).toEqual(
      expect.objectContaining({ content: [{ type: "text", text: "opt-immediate" }] }),
    );
    expect(reqRes).toEqual(
      expect.objectContaining({ content: [{ type: "text", text: "v1-task-done" }] }),
    );

    const optCall = received.find(
      (m) => m.method === "tools/call" && (m.params as JsonRecord)?.name === "opt_tool",
    );
    const reqCall = received.find(
      (m) => m.method === "tools/call" && (m.params as JsonRecord)?.name === "req_task",
    );
    expect((optCall?.params as JsonRecord)?.task).toBeUndefined();
    expect((reqCall?.params as JsonRecord)?.task).toBeDefined();
  });

  it("sends best-effort tasks/cancel when caller abortSignal fires mid-task", async () => {
    mockConfig["mcp.version_negotiation"] = "auto";
    let cancelledTaskId: string | undefined;

    const { clientTransport } = createFakeMcpServer((msg) => {
      if (msg.method === "server/discover") {
        return {
          result: {
            resultType: "complete",
            supportedVersions: [V2_VERSION],
            ttlMs: 0,
            cacheScope: "private",
            capabilities: {
              tools: {},
              extensions: { "io.modelcontextprotocol/tasks": {} },
            },
            _meta: {
              "io.modelcontextprotocol/serverInfo": { name: "fake-v2", version: "1.0.0" },
            },
          },
        };
      }
      if (msg.method === "tools/list") {
        return {
          result: {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: [
              {
                name: "hang_task",
                description: "Never finishes",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          },
        };
      }
      if (msg.method === "tools/call") {
        return {
          result: {
            resultType: "task",
            taskId: "v2-cancel-me",
            status: "working",
            createdAt: NOW_ISO,
            lastUpdatedAt: NOW_ISO,
            ttlMs: 60_000,
            pollIntervalMs: 30,
          },
        };
      }
      if (msg.method === "tasks/get") {
        return {
          result: {
            resultType: "complete",
            taskId: "v2-cancel-me",
            status: "working",
            createdAt: NOW_ISO,
            lastUpdatedAt: NOW_ISO,
            ttlMs: 60_000,
            pollIntervalMs: 30,
          },
        };
      }
      if (msg.method === "tasks/cancel") {
        cancelledTaskId = String((msg.params as JsonRecord)?.taskId ?? "");
        return {
          result: {
            resultType: "complete",
            taskId: cancelledTaskId,
            status: "cancelled",
            createdAt: NOW_ISO,
            lastUpdatedAt: NOW_ISO,
            ttlMs: 60_000,
          },
        };
      }
      return { error: { code: -32601, message: `Unhandled: ${String(msg.method)}` } };
    });

    const provider = createGracefulMcpProvider({
      label: "v2-abort",
      type: "http",
      transport: clientTransport,
    });
    openProviders.push(provider);

    const tools = (await provider.tools()) as unknown as Record<string, WrappedTool>;
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(new Error("user stopped run")), 50);

    await expect(
      tools.hang_task.execute({}, { abortSignal: abortCtrl.signal }),
    ).rejects.toThrow("user stopped run");
    expect(cancelledTaskId).toBe("v2-cancel-me");
  });

  it("enforces taskTimeoutMs and sends tasks/cancel on expiry", async () => {
    mockConfig["mcp.version_negotiation"] = "auto";
    let cancelledTaskId: string | undefined;

    const { clientTransport } = createFakeMcpServer((msg) => {
      if (msg.method === "server/discover") {
        return {
          result: {
            resultType: "complete",
            supportedVersions: [V2_VERSION],
            ttlMs: 0,
            cacheScope: "private",
            capabilities: {
              tools: {},
              extensions: { "io.modelcontextprotocol/tasks": {} },
            },
            _meta: {
              "io.modelcontextprotocol/serverInfo": { name: "fake-v2", version: "1.0.0" },
            },
          },
        };
      }
      if (msg.method === "tools/list") {
        return {
          result: {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: [
              {
                name: "slow_timeout",
                description: "Exceeds task timeout",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          },
        };
      }
      if (msg.method === "tools/call") {
        return {
          result: {
            resultType: "task",
            taskId: "v2-timeout-1",
            status: "working",
            createdAt: NOW_ISO,
            lastUpdatedAt: NOW_ISO,
            ttlMs: 60_000,
            pollIntervalMs: 25,
          },
        };
      }
      if (msg.method === "tasks/get") {
        return {
          result: {
            resultType: "complete",
            taskId: "v2-timeout-1",
            status: "working",
            createdAt: NOW_ISO,
            lastUpdatedAt: NOW_ISO,
            ttlMs: 60_000,
            pollIntervalMs: 25,
          },
        };
      }
      if (msg.method === "tasks/cancel") {
        cancelledTaskId = String((msg.params as JsonRecord)?.taskId ?? "");
        return {
          result: {
            resultType: "complete",
            taskId: cancelledTaskId,
            status: "cancelled",
            createdAt: NOW_ISO,
            lastUpdatedAt: NOW_ISO,
            ttlMs: 60_000,
          },
        };
      }
      return { error: { code: -32601, message: `Unhandled: ${String(msg.method)}` } };
    });

    const provider = createGracefulMcpProvider({
      label: "v2-timeout",
      type: "http",
      transport: clientTransport,
    });
    openProviders.push(provider);

    const tools = (await provider.tools()) as unknown as Record<string, WrappedTool>;
    await expect(
      tools.slow_timeout.execute({}, { taskTimeoutMs: 60 }),
    ).rejects.toThrow(/timed out/i);
    expect(cancelledTaskId).toBe("v2-timeout-1");
  });

  it("keeps plain direct client.callTool path for non-task legacy servers", async () => {
    mockConfig["mcp.version_negotiation"] = "legacy";

    const { clientTransport, received } = createFakeMcpServer((msg) => {
      if (msg.method === "initialize") {
        return {
          result: {
            protocolVersion: V1_VERSION,
            serverInfo: { name: "plain-legacy", version: "1.0.0" },
            capabilities: { tools: {} },
          },
        };
      }
      if (msg.method === "tools/list") {
        return {
          result: {
            tools: [
              {
                name: "echo",
                description: "Plain tool",
                inputSchema: { type: "object", properties: { msg: { type: "string" } } },
              },
            ],
          },
        };
      }
      if (msg.method === "tools/call") {
        const args = ((msg.params as JsonRecord)?.arguments ?? {}) as JsonRecord;
        return {
          result: {
            content: [{ type: "text", text: `echo:${String(args.msg ?? "")}` }],
          },
        };
      }
      return { error: { code: -32601, message: `Unhandled: ${String(msg.method)}` } };
    });

    const provider = createGracefulMcpProvider({
      label: "plain-test",
      type: "http",
      transport: clientTransport,
    });
    openProviders.push(provider);

    const tools = (await provider.tools()) as unknown as Record<string, WrappedTool>;
    const res = await tools.echo.execute({ msg: "hi" });
    expect(res).toEqual(
      expect.objectContaining({ content: [{ type: "text", text: "echo:hi" }] }),
    );
    expect(received.some((m) => String(m.method).startsWith("tasks/"))).toBe(false);
  });
});
