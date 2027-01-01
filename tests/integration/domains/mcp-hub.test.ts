import { fakeTurn, startFakeLlm } from "@nango/testkit/fake-llm";
import { fakeMcpStdioCommand, startFakeMcpHttp } from "@nango/testkit/fake-mcp";
import { startTestRuntime } from "@nango/testkit/runtime";
import { agentDef } from "@nango/testkit/seed";
import { describe, expect, it } from "vitest";

interface DiscoverSnapshot {
  health: { status: string; toolCount: number };
  tools: Array<{ name: string; rawName: string }>;
}

describe("L2 Domain: MCP Hub over Streamable HTTP and stdio", () => {
  it("discovers tools, injects vault auth headers, invokes via Inspector, and uses tool in chat over Streamable HTTP", async () => {
    const mcp = await startFakeMcpHttp();
    const llm = await startFakeLlm();
    const rt = await startTestRuntime({
      llm,
      agents: [agentDef({ id: "supervisor", role: "supervisor", mcpServers: ["fake-http"] })],
    });
    const admin = await rt.admin();

    const credRes = await admin.post("/api/credentials", {
      name: "fake-mcp-auth",
      serviceType: "mcp",
      authType: "bearer_token",
      provider: "custom",
      payload: { token: "mcp-bearer-secret-42" },
    });
    expect(credRes.status).toBe(201);

    const saveRes = await admin.put("/api/workspace/mcp/fake-http", {
      name: "Fake HTTP MCP",
      transport: "streamable-http",
      url: mcp.url,
      credentialRef: "fake-mcp-auth",
      enabled: true,
    });
    expect(saveRes.status).toBe(200);

    const discover = await admin.post<DiscoverSnapshot>("/api/mcp/servers/fake-http/discover");
    expect(discover.status).toBe(200);
    expect(discover.body.health.status).toBe("connected");
    const echoTool = discover.body.tools.find((t) => t.rawName === "echo");
    const failsTool = discover.body.tools.find((t) => t.rawName === "fails");
    expect(echoTool).toBeDefined();
    expect(failsTool).toBeDefined();

    // Verify vault bearer token was injected on outbound MCP HTTP requests.
    expect(
      mcp.requests.some((r) => r.headers.authorization === "Bearer mcp-bearer-secret-42"),
    ).toBe(true);

    // Invoke via Inspector API (routes through ToolInvoker).
    const invOk = await admin.post<{ ok: boolean; output: unknown }>("/api/mcp/invoke", {
      serverId: "fake-http",
      toolName: echoTool!.name,
      args: { message: "hello-http" },
    });
    expect(invOk.status).toBe(200);
    expect(JSON.stringify(invOk.body)).toContain("mcp-echo:hello-http");

    // Agent invokes discovered MCP tool in chat via WS + fake LLM.
    llm.enqueue(
      fakeTurn.toolCall(echoTool!.name, { message: "from-agent" }),
      fakeTurn.text("MCP tool answered."),
    );
    const ws = await admin.ws();
    const { session } = await ws.rpc<{ session: { id: string } }>({
      type: "session.create",
      activeAgentId: "supervisor",
    });
    await ws.rpc({ type: "session.subscribe", sessionId: session.id });
    const started = await ws.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: session.id,
      goal: "Call fake MCP echo",
    });
    await ws.waitForEvent("run.finished", (ev) => ev.taskId === started.task.id);

    const toolResult = ws.messages.find(
      (m) => m.type === "event" && m.event.type === "tool.result",
    );
    expect(JSON.stringify(toolResult)).toContain("mcp-echo:from-agent");
  });

  it("discovers and invokes tools from a local stdio MCP server", async () => {
    const rt = await startTestRuntime();
    const admin = await rt.admin();
    const stdio = fakeMcpStdioCommand();

    const saveRes = await admin.put("/api/workspace/mcp/fake-stdio", {
      name: "Fake Stdio MCP",
      transport: "stdio",
      command: stdio.command,
      args: stdio.args,
      enabled: true,
    });
    expect(saveRes.status).toBe(200);

    const discover = await admin.post<DiscoverSnapshot>("/api/mcp/servers/fake-stdio/discover");
    expect(discover.status).toBe(200);
    expect(discover.body.health.status).toBe("connected");
    const addTool = discover.body.tools.find((t) => t.rawName === "add");
    expect(addTool).toBeDefined();

    const inv = await admin.post("/api/mcp/invoke", {
      serverId: "fake-stdio",
      toolName: addTool!.name,
      args: { a: 19, b: 23 },
    });
    expect(inv.status).toBe(200);
    expect(JSON.stringify(inv.body)).toContain("42");
  });

  it("recovers MCP HTTP connection after server swap and blocks SSRF metadata URLs", async () => {
    const mcp1 = await startFakeMcpHttp();
    const rt = await startTestRuntime();
    const admin = await rt.admin();

    expect(
      (
        await admin.put("/api/workspace/mcp/reconn-http", {
          name: "Reconnect MCP",
          transport: "streamable-http",
          url: mcp1.url,
          enabled: true,
        })
      ).status,
    ).toBe(200);

    const firstDisc = await admin.post<DiscoverSnapshot>("/api/mcp/servers/reconn-http/discover");
    expect(firstDisc.status).toBe(200);
    expect(firstDisc.body.health.status).toBe("connected");

    // Shut down server 1 and point config to a fresh server 2 -> rediscover & invoke cleanly.
    await mcp1.close();
    const mcp2 = await startFakeMcpHttp();
    expect(
      (
        await admin.put("/api/workspace/mcp/reconn-http", {
          name: "Reconnect MCP",
          transport: "streamable-http",
          url: mcp2.url,
          enabled: true,
        })
      ).status,
    ).toBe(200);

    const secondDisc = await admin.post<DiscoverSnapshot>("/api/mcp/servers/reconn-http/discover");
    expect(secondDisc.status).toBe(200);
    expect(secondDisc.body.health.status).toBe("connected");
    const echoTool = secondDisc.body.tools.find((t) => t.rawName === "echo");
    expect(echoTool).toBeDefined();
    const inv = await admin.post("/api/mcp/invoke", {
      serverId: "reconn-http",
      toolName: echoTool!.name,
      args: { message: "after-reconnect" },
    });
    expect(inv.status).toBe(200);
    expect(JSON.stringify(inv.body)).toContain("mcp-echo:after-reconnect");

    // SSRF: MCP server URL pointing to cloud metadata IP must fail closed on discover.
    expect(
      (
        await admin.put("/api/workspace/mcp/ssrf-meta", {
          name: "Metadata SSRF",
          transport: "streamable-http",
          url: "http://169.254.169.254/latest/meta-data",
          enabled: true,
        })
      ).status,
    ).toBe(200);
    const ssrfDisc = await admin.post<DiscoverSnapshot>("/api/mcp/servers/ssrf-meta/discover");
    expect(ssrfDisc.status === 400 || ssrfDisc.body.health?.status === "error").toBe(true);
  });
});
