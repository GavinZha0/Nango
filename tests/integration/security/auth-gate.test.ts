import { startTestRuntime, WsClient } from "@nango/testkit/runtime";
import { describe, expect, it } from "vitest";

const PUBLIC_API_ROUTES = new Set([
  "GET /api/health",
  "GET /api/auth/status",
  "POST /api/auth/setup",
  "POST /api/auth/login",
  "POST /api/auth/logout",
  "GET /api/share/:token",
  "GET /api/share/:token/assets/:filename",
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

  it("rate-limits failed login and credential unlock attempts with 429 and audit logs", async () => {
    const rt = await startTestRuntime();
    const admin = await rt.admin({ email: "admin@test.local", password: "AdminPassword123!" });
    const anon = rt.anon();

    // 5 failed login attempts return 401; 6th returns 429 with Retry-After and login_locked audit log.
    for (let i = 0; i < 5; i++) {
      const res = await anon.post("/api/auth/login", {
        email: "admin@test.local",
        password: "wrong-password",
      });
      expect(res.status).toBe(401);
    }
    const lockedLogin = await anon.post<{ code?: string; retryAfterSec?: number }>(
      "/api/auth/login",
      {
        email: "admin@test.local",
        password: "AdminPassword123!",
      },
    );
    expect(lockedLogin.status).toBe(429);
    expect(lockedLogin.body.code).toBe("RATE_LIMITED");
    expect(lockedLogin.body.retryAfterSec).toBeGreaterThan(0);

    // Non-existent email on the same IP also gets generic 429 without revealing existence.
    const unknownLocked = await anon.post<{ code?: string; error?: string }>("/api/auth/login", {
      email: "nobody@test.local",
      password: "wrong-password",
    });
    expect(unknownLocked.status).toBe(429);
    expect(unknownLocked.body.error).not.toMatch(/not found|exist/i);

    // Credential unlock uses the same 5-attempt lockout independently of login bucket.
    for (let i = 0; i < 5; i++) {
      const res = await admin.post("/api/credentials/unlock", { password: "wrong-password" });
      expect(res.status).toBe(401);
    }
    const lockedUnlock = await admin.post<{ code?: string; retryAfterSec?: number }>(
      "/api/credentials/unlock",
      { password: "AdminPassword123!" },
    );
    expect(lockedUnlock.status).toBe(429);
    expect(lockedUnlock.body.code).toBe("RATE_LIMITED");

    const audit = await admin.get<{ items: Array<{ action: string; outcome: string }> }>(
      "/api/audit?action=login_locked",
    );
    expect(audit.status).toBe(200);
    expect(audit.body.items.length).toBeGreaterThanOrEqual(2);
  });
});
