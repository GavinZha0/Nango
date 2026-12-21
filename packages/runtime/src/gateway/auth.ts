// Local single-user password lock & HMAC session tokens (scrypt + timingSafeEqual, zero external auth deps).
// See docs/01-architecture/protocol-and-gateway.md.
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { NangoError } from "@nango/shared";

interface StoredAuthRecord {
  displayName: string;
  salt: string;
  hash: string;
  hmacSecret: string;
  createdAt: string;
}

const DEFAULT_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export class LocalAuthManager {
  readonly filePath: string;
  private readonly tokenTtlMs: number;
  private readonly daemonToken?: string;
  private readonly revokedSids = new Set<string>();
  private cached: StoredAuthRecord | null = null;

  constructor(dataDir: string, opts?: { tokenTtlMs?: number; daemonToken?: string }) {
    this.filePath = join(dataDir, "auth.json");
    this.tokenTtlMs = opts?.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
    this.daemonToken = opts?.daemonToken;
  }

  isInitialized(): boolean {
    return this.load() !== null;
  }

  getDisplayName(): string | undefined {
    return this.load()?.displayName;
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
      createdAt: new Date().toISOString(),
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath);
    this.cached = record;
    return this.issueToken(record.hmacSecret);
  }

  login(password: string): string {
    const rec = this.load();
    if (!rec) {
      throw new NangoError("INVALID_STATE", "Local auth has not been initialized yet");
    }
    const candidate = scryptSync(password, rec.salt, 64);
    const expected = Buffer.from(rec.hash, "hex");
    if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
      throw new NangoError("POLICY_DENIED", "Invalid password");
    }
    return this.issueToken(rec.hmacSecret);
  }

  verifyToken(token: string | undefined | null): boolean {
    if (!token) return false;
    if (this.daemonToken && token.length === this.daemonToken.length) {
      if (timingSafeEqual(Buffer.from(token), Buffer.from(this.daemonToken))) {
        return true;
      }
    }
    const rec = this.load();
    if (!rec) return false;
    const dot = token.indexOf(".");
    if (dot <= 0) return false;
    const payloadB64 = token.slice(0, dot);
    const sigHex = token.slice(dot + 1);
    const expectedHex = createHmac("sha256", rec.hmacSecret).update(payloadB64).digest("hex");
    const sigBuf = Buffer.from(sigHex, "hex");
    const expBuf = Buffer.from(expectedHex, "hex");
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      return false;
    }
    try {
      const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
        sid?: string;
        exp?: number;
      };
      if (!payload.sid || typeof payload.exp !== "number") return false;
      if (Date.now() > payload.exp) return false;
      if (this.revokedSids.has(payload.sid)) return false;
      return true;
    } catch {
      return false;
    }
  }

  logout(token: string | undefined | null): void {
    if (!token) return;
    const dot = token.indexOf(".");
    if (dot <= 0) return;
    try {
      const payload = JSON.parse(
        Buffer.from(token.slice(0, dot), "base64url").toString("utf8"),
      ) as { sid?: string };
      if (payload.sid) this.revokedSids.add(payload.sid);
    } catch {
      // Ignore malformed token on logout.
    }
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
