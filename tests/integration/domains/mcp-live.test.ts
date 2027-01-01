import { startTestRuntime } from "@nango/testkit/runtime";
import { describe, expect, it } from "vitest";

interface DiscoverSnapshot {
  health: { status: string; toolCount: number };
  tools: Array<{ name: string; rawName: string }>;
}

const LIVE_MCP_URL = "https://mcp.context7.com/mcp";

describe("L4 Live: Real online Streamable HTTP MCP server", { tags: ["live"] }, () => {
  it("discovers tools and invokes a read-only tool against Context7 MCP", async () => {
    const rt = await startTestRuntime();
    const admin = await rt.admin();

    const saveRes = await admin.put("/api/workspace/mcp/live-context7", {
      name: "Live Context7 MCP",
      transport: "streamable-http",
      url: LIVE_MCP_URL,
      enabled: true,
    });
    expect(saveRes.status).toBe(200);

    const disc = await admin.post<DiscoverSnapshot>("/api/mcp/servers/live-context7/discover");
    expect(disc.status).toBe(200);
    expect(disc.body.health.status).toBe("connected");
    expect(disc.body.tools.length).toBeGreaterThan(0);

    const resolveTool = disc.body.tools.find((t) => t.rawName === "resolve-library-id");
    expect(resolveTool).toBeDefined();

    const inv = await admin.post<{ ok: boolean; result: unknown }>("/api/mcp/invoke", {
      serverId: "live-context7",
      toolName: resolveTool!.name,
      args: { libraryName: "vitest", query: "vitest test runner" },
    });
    expect(inv.status).toBe(200);
    expect(inv.body.ok).toBe(true);
    expect(JSON.stringify(inv.body).toLowerCase()).toContain("vitest");
  }, 30_000);
});
