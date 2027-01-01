import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MCP_MARKET_CATALOG,
  McpHubToolProvider,
  matchesToolFilter,
  namespaceMcpTool,
} from "@nango/domain-mcp-hub";
import { NangoKernel, assertSafeOutboundUrl } from "@nango/kernel";
import { AgentDefinitionSchema, type McpServerConfig, type ToolGroupConfig } from "@nango/shared";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import {
  BuiltinExecutor,
  ToolRegistry,
  createReactStrategy,
  deleteToolGroupConfig,
  loadWorkspaceSnapshot,
  saveToolGroupConfig,
} from "../../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "nango-p21-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const SAMPLE_OPENAPI = {
  openapi: "3.0.3",
  servers: [{ url: "https://api.example.com" }],
  paths: {
    "/orders": {
      get: {
        operationId: "listOrders",
        summary: "List customer orders",
        parameters: [{ name: "status", in: "query", schema: { type: "string" } }],
      },
      post: {
        operationId: "createOrder",
        summary: "Create a new order",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object" } } },
        },
      },
    },
    "/orders/{id}": {
      delete: {
        operationId: "deleteOrder",
        summary: "Permanently delete an order",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      },
    },
  },
};

describe("P2.1: AuthResolver & Complete MCP Hub (OpenAPI, Groups, FTS5 Smart Mode, SSRF)", () => {
  it("ingests OpenAPI with risk tiers, SSRF guard, virtual groups, FTS5 Smart Mode, and call_tool security unwrap", async () => {
    const dir = makeTemp();
    const specFile = join(dir, "orders.openapi.json");
    writeFileSync(specFile, JSON.stringify(SAMPLE_OPENAPI));

    // SSRF guard blocks cloud metadata & non-HTTP(S) schemes while allowing localhost & LAN services
    expect(() => assertSafeOutboundUrl("http://169.254.169.254/latest/meta-data")).toThrow(/SSRF/);
    expect(() => assertSafeOutboundUrl("file:///etc/passwd")).toThrow(/protocol/);
    expect(assertSafeOutboundUrl("http://127.0.0.1:8080/search").hostname).toBe("127.0.0.1");
    expect(assertSafeOutboundUrl("http://localhost:7693/mcp").hostname).toBe("localhost");
    expect(MCP_MARKET_CATALOG.length).toBeGreaterThanOrEqual(5);

    const fetchedCalls: Array<{ url: string; method: string; auth?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      fetchedCalls.push({
        url: String(input),
        method: init?.method ?? "GET",
        auth: headers.get("authorization") ?? undefined,
      });
      return new Response(JSON.stringify({ items: [{ id: "ord_1" }] }), { status: 200 });
    };

    // Deterministic 24/64-char tool naming prevents silent truncation collisions
    const longA = namespaceMcpTool(
      "prod_cluster_inspection_host_01_very_long_name",
      "get_network_interface_packet_drop_statistics_counters_tx",
    );
    const longB = namespaceMcpTool(
      "prod_cluster_inspection_host_01_very_long_name",
      "get_network_interface_packet_drop_statistics_counters_rx",
    );
    expect(longA.length).toBeLessThanOrEqual(64);
    expect(longB.length).toBeLessThanOrEqual(64);
    expect(longA).not.toBe(longB);

    // Universal toolFilter: name glob, path, HTTP method, read-only, cross-dimension AND, and ! negation
    expect(
      matchesToolFilter({ rawName: "listOrders", path: "/orders", method: "GET", isWrite: false }, [
        "/orders",
        "GET",
        "HEAD",
      ]),
    ).toBe(true);
    expect(
      matchesToolFilter(
        { rawName: "deleteOrder", path: "/orders/{id}", method: "DELETE", isWrite: true },
        ["/orders", "GET", "HEAD"],
      ),
    ).toBe(false);
    expect(
      matchesToolFilter({ rawName: "fetch_status", isWrite: false }, ["get_*", "fetch_*"]),
    ).toBe(true);
    expect(matchesToolFilter({ rawName: "delete_user", isWrite: true }, ["!delete_*"])).toBe(false);
    expect(matchesToolFilter({ rawName: "read_cpu", isWrite: false }, ["read-only"])).toBe(true);
    expect(matchesToolFilter({ rawName: "restart_svc", isWrite: true }, ["read-only"])).toBe(false);

    const servers: McpServerConfig[] = [
      {
        id: "orders_api",
        group: "Commerce",
        transport: "openapi",
        specPath: specFile,
        credentialRef: "orders-token",
        enabled: true,
      },
      {
        id: "secret_api",
        transport: "openapi",
        specPath: specFile,
        enabled: true,
        toolFilter: ["read-only"],
      },
    ];
    const groups: ToolGroupConfig[] = [
      {
        id: "ops-orders",
        description: "Orders group",
        members: [{ serverId: "orders_api", tools: ["listOrders", "deleteOrder"] }],
      },
    ];

    const hub = new McpHubToolProvider({
      getServers: () => servers,
      getGroups: () => groups,
      resolveAuth: () => ({
        headers: { Authorization: "Bearer ord-secret" },
        queryParams: {},
        env: {},
      }),
      fetchImpl: mockFetch,
    });

    // 0. SECURITY (P0-3): Empty mcpServers + toolGroups grants zero MCP tools; wildcard "*" is forbidden.
    const emptyDefs = await hub.listTools({
      agentId: "none-agent",
      mcpServers: [],
      toolGroups: [],
      allowWrites: false,
    });
    expect(emptyDefs).toEqual([]);
    expect(hub.getServerHealth().every((h) => h.status === "idle")).toBe(true);

    const wildcardDefs = await hub.listTools({
      agentId: "wildcard-agent",
      mcpServers: ["*"],
      allowWrites: false,
    });
    expect(wildcardDefs).toEqual([]);
    expect(hub.getServerHealth().every((h) => h.status === "idle")).toBe(true);
    expect(
      AgentDefinitionSchema.safeParse({
        id: "bad-agent",
        name: "Bad",
        mcpServers: ["*"],
        sourcePath: "agents/bad.md",
      }).success,
    ).toBe(false);

    // 1. Virtual group filtering: only listOrders & deleteOrder exposed (no createOrder, no secret_api)
    const directDefs = await hub.listTools({
      agentId: "ops",
      toolGroups: ["ops-orders"],
      allowWrites: false,
    });
    expect(directDefs.map((d) => d.name).sort()).toEqual([
      "orders_api_deleteOrder",
      "orders_api_listOrders",
    ]);
    expect(directDefs.find((d) => d.name === "orders_api_listOrders")?.description).toBe(
      "List customer orders",
    );
    expect(directDefs.find((d) => d.name === "orders_api_deleteOrder")?.riskLevel).toBe("high");
    expect(hub.getServerHealth().find((h) => h.serverId === "orders_api")?.status).toBe(
      "connected",
    );

    // 2. Smart Mode exposes only search_tools & call_tool, and search_tools finds via SQLite FTS5 (including group)
    const smartDefs = await hub.listTools({
      agentId: "ops",
      toolGroups: ["ops-orders"],
      toolDiscoveryMode: "smart",
      allowWrites: false,
    });
    expect(smartDefs.map((d) => d.name)).toEqual(["search_tools", "call_tool"]);

    const searchRes = (await hub.invoke(
      "search_tools",
      { query: "Commerce status" },
      {
        sessionId: "s1",
        taskId: "t1",
        runId: "r1",
        agentId: "ops",
        workingDir: null,
        unattended: false,
        signal: new AbortController().signal,
      },
    )) as { tools: Array<{ name: string }> };
    expect(searchRes.tools.map((t) => t.name)).toContain("orders_api_listOrders");

    // 2b. Another agent listing a different server must NOT wipe ops's FTS5 index entries
    await hub.listTools({
      agentId: "reader",
      userId: "bob",
      mcpServers: ["secret_api"],
      toolDiscoveryMode: "smart",
      allowWrites: false,
    });
    const searchAfterOtherAgent = (await hub.invoke(
      "search_tools",
      { query: "orders status" },
      {
        sessionId: "s1",
        taskId: "t1",
        runId: "r1",
        agentId: "ops",
        workingDir: null,
        unattended: false,
        signal: new AbortController().signal,
      },
    )) as { tools: Array<{ name: string }> };
    expect(searchAfterOtherAgent.tools.map((t) => t.name)).toContain("orders_api_listOrders");

    // disconnectServer cleans up toolMap and health for removed/disabled servers
    await hub.disconnectServer("secret_api");
    expect(hub.getToolMetadata("secret_api_listOrders")).toBeUndefined();

    // 3. SECURITY: call_tool wrapping DELETE orders_api_deleteOrder MUST unwrap and suspend for approval!
    const kernel = new NangoKernel({ dataDir: join(dir, "data") });
    kernel.security.setGrant({ agentId: "ops", allowWrites: true, approvalMode: "auto" });
    const registry = new ToolRegistry();
    registry.register(hub);

    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: "tool-call" as const,
              toolCallId: "tc_del",
              toolName: "call_tool",
              input: JSON.stringify({ toolName: "orders_api_deleteOrder", args: { id: "ord_1" } }),
            },
            {
              type: "finish" as const,
              finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
            },
          ],
        }),
      }),
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
        resolveCallToolMeta: (name) => hub.getToolMetadata(name),
        resolveTools: (_agentId, ctx, signal) =>
          registry.buildToolSet(
            {
              agentId: "ops",
              toolGroups: ["ops-orders"],
              toolDiscoveryMode: "smart",
              allowWrites: true,
              approvalMode: "auto",
            },
            {
              sessionId: ctx.sessionId,
              userId: ctx.userId,
              taskId: ctx.task.id,
              runId: ctx.run.id,
              agentId: "ops",
              workingDir: null,
              unattended: false,
              signal,
            },
          ),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession({ activeAgentId: "ops" });
    const task = kernel.submitTask({
      sessionId: ses.id,
      title: "Delete via smart call_tool",
      goal: "Delete order ord_1",
    });
    await kernel.waitForIdle();

    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");
    expect(fetchedCalls).toHaveLength(0);

    // 4. SQLite-backed MCP tool history: BlobStore externalization + pinned protection on eviction
    const bigPayload = { data: "x".repeat(12_000) };
    const h1 = kernel.store.mcpHistory.saveMcpToolHistory({
      serverId: "orders_api",
      toolName: "orders_listOrders",
      args: { status: "open" },
      result: bigPayload,
      durationMs: 42,
      maxUnpinned: 1,
    });
    kernel.store.mcpHistory.toggleMcpToolHistoryPin(h1.id);
    kernel.store.mcpHistory.saveMcpToolHistory({
      serverId: "orders_api",
      toolName: "orders_listOrders",
      args: { status: "closed" },
      result: { ok: true },
      durationMs: 12,
      maxUnpinned: 1,
    });
    kernel.store.mcpHistory.saveMcpToolHistory({
      serverId: "orders_api",
      toolName: "orders_listOrders",
      args: { status: "pending" },
      result: { ok: true },
      durationMs: 15,
      maxUnpinned: 1,
    });
    const hist = kernel.store.mcpHistory.listMcpToolHistory({
      serverId: "orders_api",
      toolName: "orders_listOrders",
    });
    expect(hist).toHaveLength(2); // 1 pinned + 1 latest unpinned
    expect(hist[0]!.pinned).toBe(true);
    expect((hist[0]!.result as { data: string }).data.length).toBe(12_000);

    // 5. Virtual Tool Group CRUD persistence in config/mcp.json
    const wsDir = join(dir, "space");
    saveToolGroupConfig(wsDir, "cluster-inspect", {
      description: "Cluster inspection slice",
      members: [{ serverId: "orders_api", tools: ["listOrders"] }],
    });
    expect(loadWorkspaceSnapshot(wsDir).toolGroups.get("cluster-inspect")?.members).toHaveLength(1);
    deleteToolGroupConfig(wsDir, "cluster-inspect");
    expect(loadWorkspaceSnapshot(wsDir).toolGroups.get("cluster-inspect")).toBeUndefined();

    await hub.closeAll();
    await kernel.shutdown();
  });
});
