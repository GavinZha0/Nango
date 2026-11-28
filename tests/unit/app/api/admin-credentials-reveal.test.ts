import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { randomBytes } from "crypto";
import { hashPassword } from "better-auth/crypto";

const KEY_K1: string = randomBytes(32).toString("hex");
process.env.CREDENTIAL_ENCRYPTION_KEYRING = `k1=${KEY_K1}`;
process.env.CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID = "k1";

const { getSessionMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
}));

vi.mock("@/lib/auth/auth-instance", () => ({
  getSession: getSessionMock,
}));

vi.mock("@/lib/db", async () => {
  const { createDrizzleMock } = await import("tests/unit/helpers");
  return { db: createDrizzleMock() };
});

import { db } from "@/lib/db";
import { createMockRequest, type MockDrizzleDb } from "tests/unit/helpers";
import { ADMIN_USER, createMockSession } from "tests/unit/fixtures";
import { encrypt } from "@/lib/credentials/crypto";
import { resetRevealSessionsForTest } from "@/lib/credentials/reveal-session";
import { POST as unlockRoute } from "@/app/api/admin/credentials/unlock/route";
import { POST as lockRoute } from "@/app/api/admin/credentials/lock/route";
import { GET as secretsRoute } from "@/app/api/admin/credentials/secrets/route";

const dbMock = db as unknown as MockDrizzleDb;

describe("Admin Credential Reveal Window API", () => {
  let validHash: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    dbMock.$reset();
    resetRevealSessionsForTest();
    delete process.env.NANGO_DISABLE_ADMIN_CREDENTIAL_REVEAL;
    validHash = await hashPassword("correct-password");
    getSessionMock.mockResolvedValue(createMockSession(ADMIN_USER));
  });

  afterEach(() => {
    delete process.env.NANGO_DISABLE_ADMIN_CREDENTIAL_REVEAL;
  });

  it("blocks /secrets when not unlocked", async () => {
    const req = createMockRequest("/api/admin/credentials/secrets");
    const res = await secretsRoute(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(403);
  });

  it("rejects wrong password and rate-limits after 5 failures", async () => {
    for (let i = 0; i < 5; i++) {
      dbMock.$enqueue([{ password: validHash }]);
      const req = createMockRequest("/api/admin/credentials/unlock", {
        method: "POST",
        body: { password: "wrong-password" },
      });
      const res = await unlockRoute(req, { params: Promise.resolve({}) });
      expect(res.status).toBe(403);
    }

    const blockedReq = createMockRequest("/api/admin/credentials/unlock", {
      method: "POST",
      body: { password: "correct-password" },
    });
    const blockedRes = await unlockRoute(blockedReq, { params: Promise.resolve({}) });
    expect(blockedRes.status).toBe(429);
  });

  it("unlocks for 3 minutes, serves decrypted secrets with no-store, and revokes on /lock", async () => {
    dbMock.$enqueue([{ password: validHash }]);
    const unlockReq = createMockRequest("/api/admin/credentials/unlock", {
      method: "POST",
      body: { password: "correct-password" },
    });
    const unlockRes = await unlockRoute(unlockReq, { params: Promise.resolve({}) });
    expect(unlockRes.status).toBe(200);
    const unlockBody = await unlockRes.json();
    expect(unlockBody.unlocked).toBe(true);
    expect(unlockBody.expiresAt).toBeGreaterThan(Date.now());

    // Read secrets while unlocked
    dbMock.$enqueue([
      { id: "cred-1", encryptedPayload: encrypt({ key: "sk-live-secret-999" }) },
    ]);
    const secretsReq = createMockRequest("/api/admin/credentials/secrets");
    const secretsRes = await secretsRoute(secretsReq, { params: Promise.resolve({}) });
    expect(secretsRes.status).toBe(200);
    expect(secretsRes.headers.get("cache-control")).toContain("no-store");
    const secretsBody = await secretsRes.json();
    expect(secretsBody.secrets["cred-1"]).toEqual({ key: "sk-live-secret-999" });

    // Lock immediately
    const lockReq = createMockRequest("/api/admin/credentials/lock", { method: "POST" });
    const lockRes = await lockRoute(lockReq, { params: Promise.resolve({}) });
    expect(lockRes.status).toBe(204);

    // Subsequent /secrets call must fail
    const afterLockRes = await secretsRoute(
      createMockRequest("/api/admin/credentials/secrets"),
      { params: Promise.resolve({}) },
    );
    expect(afterLockRes.status).toBe(403);
  });

  it("respects NANGO_DISABLE_ADMIN_CREDENTIAL_REVEAL=1", async () => {
    process.env.NANGO_DISABLE_ADMIN_CREDENTIAL_REVEAL = "1";
    const req = createMockRequest("/api/admin/credentials/unlock", {
      method: "POST",
      body: { password: "correct-password" },
    });
    const res = await unlockRoute(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(403);
  });
});
