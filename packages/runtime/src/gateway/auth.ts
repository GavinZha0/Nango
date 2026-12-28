// Local single-user password lock & HMAC session tokens (scrypt + timingSafeEqual, zero external auth deps).
// See docs/01-architecture/protocol-and-gateway.md.
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_USER_ID, NangoError } from "@nango/shared";

export interface AuthIdentity {
  userId: string;
  displayName: string;
}

interface RevokedTokenEntry {
  sid: string;
  exp: number;
}

interface StoredAuthRecord {
  displayName: string;
  salt: string;
  hash: string;
  hmacSecret: string;
  revokedSids?: RevokedTokenEntry[];
  createdAt: string;
}

const DEFAULT_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export class LocalAuthManager {
  readonly filePath: string;
  private readonly tokenTtlMs: number;
  private readonly daemonToken?: string;
  private cached: StoredAuthRecord | null = null;

  constructor(dataDir: string, opts?: { tokenTtlMs?: number; daemonToken?: string }) {
    this.filePath = join(dataDir, "auth.json");
    this.tokenTtlMs = opts?.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
    this.daemonToken = opts?.daemonToken;
  }

  isInitialized(): boolean {
    return this.load() !== null;
  }

  getDisplayName(_userId?: string): string | undefined {
    return this.load()?.displayName;
  }

  getTokenTtlSec(): number {
    return Math.floor(this.tokenTtlMs / 1000);
  }

  setup(password: string, displayName = "User"): string {
    if (this.isInitialized()) {
      throw new NangoError("INVALID_STATE", "Local auth is already initialized");
    }
    const cleanName = displayName.trim();
    if (!cleanName) {
      throw new NangoError("INVALID_STATE", "Name is required");
    }
    if (password.length < 6) {
      throw new NangoError("INVALID_STATE", "Password must be at least 6 characters");
    }
    const salt = randomBytes(16).toString("hex");
    const hash = scryptSync(password, salt, 64).toString("hex");
    const hmacSecret = randomBytes(32).toString("hex");
    const record: StoredAuthRecord = {
      displayName: cleanName,
      salt,
      hash,
      hmacSecret,
      revokedSids: [],
      createdAt: new Date().toISOString(),
    };
    this.persist(record);
    return this.issueToken(record.hmacSecret);
  }

  verifyPassword(password: string): void {
    const rec = this.load();
    if (!rec) {
      throw new NangoError("INVALID_STATE", "Local auth has not been initialized yet");
    }
    const candidate = scryptSync(password, rec.salt, 64);
    const expected = Buffer.from(rec.hash, "hex");
    if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
      throw new NangoError("POLICY_DENIED", "Invalid password");
    }
  }

  login(password: string): string {
    this.verifyPassword(password);
    const rec = this.load()!;
    return this.issueToken(rec.hmacSecret);
  }

  verifyTokenIdentity(token: string | undefined | null): AuthIdentity | null {
    if (!token) return null;
    const rec = this.load();
    if (this.daemonToken && token.length === this.daemonToken.length) {
      if (timingSafeEqual(Buffer.from(token), Buffer.from(this.daemonToken))) {
        return { userId: DEFAULT_USER_ID, displayName: rec?.displayName ?? "Daemon" };
      }
    }
    if (!rec) return null;
    const payload = this.parseVerifiedPayload(token, rec.hmacSecret);
    if (!payload) return null;
    const now = Date.now();
    if (now > payload.exp) return null;
    if (rec.revokedSids?.some((r) => r.sid === payload.sid && r.exp > now)) return null;
    return { userId: DEFAULT_USER_ID, displayName: rec.displayName };
  }

  verifyToken(token: string | undefined | null): boolean {
    return this.verifyTokenIdentity(token) !== null;
  }

  logout(token: string | undefined | null): void {
    if (!token) return;
    const rec = this.load();
    if (!rec) return;
    // SECURITY: Verify signature before persisting revocation so forged tokens cannot bloat auth.json.
    const payload = this.parseVerifiedPayload(token, rec.hmacSecret);
    const now = Date.now();
    if (!payload || payload.exp <= now) return;
    const active = (rec.revokedSids ?? []).filter((r) => r.exp > now);
    if (active.some((r) => r.sid === payload.sid)) return;
    active.push({ sid: payload.sid, exp: payload.exp });
    this.persist({ ...rec, revokedSids: active });
  }

  private parseVerifiedPayload(
    token: string,
    hmacSecret: string,
  ): { sid: string; exp: number } | null {
    const dot = token.indexOf(".");
    if (dot <= 0) return null;
    const payloadB64 = token.slice(0, dot);
    const sigHex = token.slice(dot + 1);
    const expectedHex = createHmac("sha256", hmacSecret).update(payloadB64).digest("hex");
    const sigBuf = Buffer.from(sigHex, "hex");
    const expBuf = Buffer.from(expectedHex, "hex");
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    try {
      const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
        sid?: string;
        exp?: number;
      };
      if (!payload.sid || typeof payload.exp !== "number") return null;
      return { sid: payload.sid, exp: payload.exp };
    } catch {
      return null;
    }
  }

  private persist(record: StoredAuthRecord): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath);
    this.cached = record;
  }

  private issueToken(hmacSecret: string): string {
    const payload = {
      sid: randomBytes(12).toString("hex"),
      exp: Date.now() + this.tokenTtlMs,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = createHmac("sha256", hmacSecret).update(payloadB64).digest("hex");
    return `${payloadB64}.${sig}`;
  }

  private load(): StoredAuthRecord | null {
    if (this.cached) return this.cached;
    if (!existsSync(this.filePath)) return null;
    this.cached = JSON.parse(readFileSync(this.filePath, "utf8")) as StoredAuthRecord;
    return this.cached;
  }
}
