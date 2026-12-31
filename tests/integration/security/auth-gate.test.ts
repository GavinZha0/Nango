import { startTestRuntime, WsClient } from "@nango/testkit/runtime";
import { describe, expect, it } from "vitest";

const PUBLIC_API_ROUTES = new Set([
  "GET /api/health",
  "GET /api/auth/status",
  "POST /api/auth/setup",
  "POST /api/auth/login",
  "POST /api/auth/logout",
]);

describe("L2 Security: Auth gate, admin-only routes, and WS auth", () => {
  it("rejects unauthenticated requests across every registered /api/* route", async () => {
    const rt = await startTestRuntime();
    await rt.admin();
    const anon = rt.anon();

    const seen = new Set<string>();
    const protectedRoutes: Array<{ method: string; path: string }> = [];

    for (const r of rt.runtime.gateway.app.routes) {
      if (r.method === "ALL" || !r.path.startsWith("/api/") || r.path.includes("*")) continue;
      const key = `${r.method} ${r.path}`;
      if (PUBLIC_API_ROUTES.has(key) || seen.has(key)) continue;
      seen.add(key);
      protectedRoutes.push({ method: r.method, path: r.path });
    }

    expect(protectedRoutes.length).toBeGreaterThan(20);

    const failures: string[] = [];
    for (const { method, path } of protectedRoutes) {
      const concretePath = path.replace(/:[^/]+/g, "nonexistent-id");
      const hasBody = method === "POST" || method === "PUT" || method === "PATCH";
      const res = await anon.request(method, concretePath, hasBody ? {} : undefined);
      if (res.status !== 401) {
        failures.push(`${method} ${path} -> ${res.status}`);
      }
    }

    expect(failures).toEqual([]);
  });

  it("blocks members from admin-only endpoints and enforces mandatory password change", async () => {
    const rt = await startTestRuntime();
    const admin = await rt.admin();
    const bob = await rt.member("bob");

    expect((await bob.get("/api/auth/users")).status).toBe(403);
    expect((await bob.get("/api/audit")).status).toBe(403);
    expect(
      (
        await bob.post("/api/auth/users", {
          email: "carol@test.local",
          displayName: "Carol",
          tempPassword: "TempPassword123!",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await bob.post("/api/credentials", {
          name: "shared-attempt",
          serviceType: "llm",
          authType: "api_key",
          provider: "openai",
          scope: "shared",
          payload: { apiKey: "sk-member-shared-blocked" },
        })
      ).status,
    ).toBe(403);

    // Fresh member with temporary password is gated until changing password.
    const created = await admin.post("/api/auth/users", {
      email: "temp@test.local",
      displayName: "Temp User",
      tempPassword: "TempPassword123!",
      role: "member",
    });
    expect(created.status).toBe(201);

    const tempClient = await rt.login("temp@test.local", "TempPassword123!");
    const blocked = await tempClient.get<{ code?: string }>("/api/workspace");
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe("PASSWORD_CHANGE_REQUIRED");
  });

  it("enforces WS auth: rejects anonymous and ?token=, allows single-use ?ticket= and Bearer", async () => {
    const rt = await startTestRuntime();
    const admin = await rt.admin();

    await expect(WsClient.connect(rt.wsUrl)).rejects.toThrow(/401/);
    await expect(
      WsClient.connect(`${rt.wsUrl}?token=${encodeURIComponent(admin.token!)}`),
    ).rejects.toThrow(/401/);

    const ticketRes = await admin.post<{ ticket: string }>("/api/auth/ws-ticket");
    expect(ticketRes.status).toBe(200);
    const ticketUrl = `${rt.wsUrl}?ticket=${encodeURIComponent(ticketRes.body.ticket)}`;

    const ws1 = await WsClient.connect(ticketUrl);
    await ws1.close();

    // Replay of consumed single-use ticket must be rejected.
    await expect(WsClient.connect(ticketUrl)).rejects.toThrow(/401/);

    // Bearer header is accepted.
    const ws2 = await WsClient.connect(rt.wsUrl, { authorization: `Bearer ${admin.token!}` });
    await ws2.close();
  });
});
