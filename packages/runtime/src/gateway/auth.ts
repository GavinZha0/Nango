// Local & small-team password auth, HMAC session tokens, and one-time WS tickets (zero external deps).
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomicFile } from "@nango/kernel";
import {
  DEFAULT_USER_ID,
  NangoError,
  createId,
  type PublicUserRecord,
  type UserRole,
} from "@nango/shared";

export interface AuthIdentity {
  userId: string;
  email: string;
  displayName: string;
  role: UserRole;
  mustChangePassword: boolean;
}

interface StoredUserRecord {
  userId: string;
  email: string;
  displayName: string;
  role: UserRole;
  salt: string;
  hash: string;
  mustChangePassword: boolean;
  disabled: boolean;
  tokenValidAfter: number;
  createdAt: string;
}

interface RevokedTokenEntry {
  sid: string;
  exp: number;
}

interface StoredAuthRecord {
  version: 2;
  hmacSecret: string;
  users: StoredUserRecord[];
  revokedSids?: RevokedTokenEntry[];
  createdAt: string;
}

interface WsTicketEntry {
  userId: string;
  exp: number;
}

const DEFAULT_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WS_TICKET_TTL_MS = 30 * 1000;
const TEMP_PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%";

function generateTempPassword(length = 12): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += TEMP_PASSWORD_ALPHABET[bytes[i]! % TEMP_PASSWORD_ALPHABET.length];
  }
  return out;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function hashPassword(
  password: string,
  salt = randomBytes(16).toString("hex"),
): {
  salt: string;
  hash: string;
} {
  return { salt, hash: scryptSync(password, salt, 64).toString("hex") };
}

function passwordMatches(password: string, salt: string, expectedHex: string): boolean {
  const candidate = scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function toPublicUser(u: StoredUserRecord): PublicUserRecord {
  return {
    userId: u.userId,
    email: u.email,
    displayName: u.displayName,
    role: u.role,
    mustChangePassword: u.mustChangePassword,
    disabled: u.disabled,
    createdAt: u.createdAt,
  };
}

export class LocalAuthManager {
  readonly filePath: string;
  private readonly tokenTtlMs: number;
  private readonly wsTicketTtlMs: number;
  private readonly daemonToken?: string;
  private cached: StoredAuthRecord | null = null;
  private readonly wsTickets = new Map<string, WsTicketEntry>();

  constructor(
    dataDir: string,
    opts?: { tokenTtlMs?: number; wsTicketTtlMs?: number; daemonToken?: string },
  ) {
    this.filePath = join(dataDir, "auth.json");
    this.tokenTtlMs = opts?.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
    this.wsTicketTtlMs = opts?.wsTicketTtlMs ?? WS_TICKET_TTL_MS;
    this.daemonToken = opts?.daemonToken;
  }

  isInitialized(): boolean {
    const rec = this.load();
    return rec !== null && rec.users.length > 0;
  }

  getDisplayName(userId?: string): string | undefined {
    const rec = this.load();
    if (!rec || rec.users.length === 0) return undefined;
    const user = userId ? rec.users.find((u) => u.userId === userId) : rec.users[0];
    return user?.displayName;
  }

  getTokenTtlSec(): number {
    return Math.floor(this.tokenTtlMs / 1000);
  }

  setup(input: { email: string; displayName: string; password: string }): {
    token: string;
    user: PublicUserRecord;
  } {
    if (this.isInitialized()) {
      throw new NangoError("INVALID_STATE", "Auth is already initialized");
    }
    const email = normalizeEmail(input.email);
    const displayName = input.displayName.trim();
    if (!email || !email.includes("@")) {
      throw new NangoError("INVALID_STATE", "Valid email is required");
    }
    if (!displayName) {
      throw new NangoError("INVALID_STATE", "Name is required");
    }
    if (input.password.length < 6) {
      throw new NangoError("INVALID_STATE", "Password must be at least 6 characters");
    }
    const now = Date.now();
    const { salt, hash } = hashPassword(input.password);
    const hmacSecret = randomBytes(32).toString("hex");
    const admin: StoredUserRecord = {
      userId: createId("usr"),
      email,
      displayName,
      role: "admin",
      salt,
      hash,
      mustChangePassword: false,
      disabled: false,
      tokenValidAfter: now,
      createdAt: new Date(now).toISOString(),
    };
    const record: StoredAuthRecord = {
      version: 2,
      hmacSecret,
      users: [admin],
      revokedSids: [],
      createdAt: admin.createdAt,
    };
    this.persist(record);
    return { token: this.issueToken(record.hmacSecret, admin.userId), user: toPublicUser(admin) };
  }

  login(email: string, password: string): { token: string; user: PublicUserRecord } {
    const rec = this.load();
    if (!rec || rec.users.length === 0) {
      throw new NangoError("INVALID_STATE", "Auth has not been initialized yet");
    }
    const normEmail = normalizeEmail(email);
    const user = rec.users.find((u) => u.email === normEmail);
    if (!user || !passwordMatches(password, user.salt, user.hash)) {
      throw new NangoError("POLICY_DENIED", "Invalid email or password");
    }
    if (user.disabled) {
      throw new NangoError("POLICY_DENIED", "Account is disabled");
    }
    return { token: this.issueToken(rec.hmacSecret, user.userId), user: toPublicUser(user) };
  }

  verifyPassword(password: string, userId: string): void {
    const rec = this.load();
    if (!rec || rec.users.length === 0) {
      throw new NangoError("INVALID_STATE", "Auth has not been initialized yet");
    }
    const user = rec.users.find((u) => u.userId === userId);
    if (!user || user.disabled || !passwordMatches(password, user.salt, user.hash)) {
      throw new NangoError("POLICY_DENIED", "Invalid password");
    }
  }

  changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): { token: string; user: PublicUserRecord } {
    const rec = this.load();
    if (!rec) throw new NangoError("INVALID_STATE", "Auth has not been initialized yet");
    const idx = rec.users.findIndex((u) => u.userId === userId);
    const user = idx >= 0 ? rec.users[idx] : undefined;
    if (!user || user.disabled) {
      throw new NangoError("NOT_FOUND", "User not found");
    }
    if (!passwordMatches(currentPassword, user.salt, user.hash)) {
      throw new NangoError("POLICY_DENIED", "Current password is incorrect");
    }
    if (newPassword.length < 6) {
      throw new NangoError("INVALID_STATE", "New password must be at least 6 characters");
    }
    if (passwordMatches(newPassword, user.salt, user.hash)) {
      throw new NangoError("INVALID_STATE", "New password must differ from current password");
    }
    const { salt, hash } = hashPassword(newPassword);
    const now = Date.now();
    const updated: StoredUserRecord = {
      ...user,
      salt,
      hash,
      mustChangePassword: false,
      tokenValidAfter: now,
    };
    const nextUsers = [...rec.users];
    nextUsers[idx] = updated;
    this.persist({ ...rec, users: nextUsers });
    this.invalidateTicketsForUser(userId);
    return {
      token: this.issueToken(rec.hmacSecret, updated.userId, now),
      user: toPublicUser(updated),
    };
  }

  listUsers(): PublicUserRecord[] {
    const rec = this.load();
    return (rec?.users ?? []).map(toPublicUser);
  }

  createUser(input: {
    email: string;
    displayName: string;
    tempPassword: string;
    role?: UserRole;
  }): PublicUserRecord {
    const rec = this.load();
    if (!rec || rec.users.length === 0) {
      throw new NangoError("INVALID_STATE", "Auth has not been initialized yet");
    }
    const email = normalizeEmail(input.email);
    const displayName = input.displayName.trim();
    if (!email || !email.includes("@")) {
      throw new NangoError("INVALID_STATE", "Valid email is required");
    }
    if (!displayName) {
      throw new NangoError("INVALID_STATE", "Name is required");
    }
    if (input.tempPassword.length < 6) {
      throw new NangoError("INVALID_STATE", "Temporary password must be at least 6 characters");
    }
    if (rec.users.some((u) => u.email === email)) {
      throw new NangoError("INVALID_STATE", `User with email '${email}' already exists`);
    }
    const now = Date.now();
    const { salt, hash } = hashPassword(input.tempPassword);
    const created: StoredUserRecord = {
      userId: createId("usr"),
      email,
      displayName,
      role: input.role ?? "member",
      salt,
      hash,
      mustChangePassword: true,
      disabled: false,
      tokenValidAfter: now,
      createdAt: new Date(now).toISOString(),
    };
    this.persist({ ...rec, users: [...rec.users, created] });
    return toPublicUser(created);
  }

  updateUser(
    userId: string,
    patch: { displayName?: string; role?: UserRole; disabled?: boolean },
    actorUserId?: string,
  ): PublicUserRecord {
    const rec = this.load();
    if (!rec) throw new NangoError("INVALID_STATE", "Auth has not been initialized yet");
    const idx = rec.users.findIndex((u) => u.userId === userId);
    const existing = idx >= 0 ? rec.users[idx] : undefined;
    if (!existing) throw new NangoError("NOT_FOUND", `User not found: ${userId}`);

    if (actorUserId && userId === actorUserId) {
      if (patch.role !== undefined && patch.role !== existing.role) {
        throw new NangoError("INVALID_STATE", "Cannot change your own role");
      }
      if (patch.disabled === true) {
        throw new NangoError("INVALID_STATE", "Cannot disable your own account");
      }
    }

    const nextRole = patch.role ?? existing.role;
    const nextDisabled = patch.disabled ?? existing.disabled;
    const wouldLoseLastAdmin =
      existing.role === "admin" &&
      !existing.disabled &&
      (nextRole !== "admin" || nextDisabled) &&
      rec.users.filter((u) => u.role === "admin" && !u.disabled && u.userId !== userId).length ===
        0;
    if (wouldLoseLastAdmin) {
      throw new NangoError("INVALID_STATE", "Cannot disable or demote the last active admin");
    }

    const updated: StoredUserRecord = {
      ...existing,
      displayName: patch.displayName?.trim() || existing.displayName,
      role: nextRole,
      disabled: nextDisabled,
      tokenValidAfter: nextDisabled ? Date.now() : existing.tokenValidAfter,
    };
    const nextUsers = [...rec.users];
    nextUsers[idx] = updated;
    this.persist({ ...rec, users: nextUsers });
    if (nextDisabled) this.invalidateTicketsForUser(userId);
    return toPublicUser(updated);
  }

  resetPassword(
    userId: string,
    tempPassword?: string,
    actorUserId?: string,
  ): { user: PublicUserRecord; tempPassword: string } {
    const rec = this.load();
    if (!rec) throw new NangoError("INVALID_STATE", "Auth has not been initialized yet");
    if (actorUserId && userId === actorUserId) {
      throw new NangoError("INVALID_STATE", "Cannot reset your own password");
    }
    const idx = rec.users.findIndex((u) => u.userId === userId);
    const existing = idx >= 0 ? rec.users[idx] : undefined;
    if (!existing) throw new NangoError("NOT_FOUND", `User not found: ${userId}`);
    const nextPass = tempPassword ?? generateTempPassword();
    if (nextPass.length < 6) {
      throw new NangoError("INVALID_STATE", "Temporary password must be at least 6 characters");
    }
    const { salt, hash } = hashPassword(nextPass);
    const updated: StoredUserRecord = {
      ...existing,
      salt,
      hash,
      mustChangePassword: true,
      tokenValidAfter: Date.now(),
    };
    const nextUsers = [...rec.users];
    nextUsers[idx] = updated;
    this.persist({ ...rec, users: nextUsers });
    this.invalidateTicketsForUser(userId);
    return { user: toPublicUser(updated), tempPassword: nextPass };
  }

  deleteUser(userId: string, actorUserId: string): void {
    const rec = this.load();
    if (!rec) throw new NangoError("INVALID_STATE", "Auth has not been initialized yet");
    if (userId === actorUserId) {
      throw new NangoError("INVALID_STATE", "Cannot delete your own account");
    }
    const existing = rec.users.find((u) => u.userId === userId);
    if (!existing) throw new NangoError("NOT_FOUND", `User not found: ${userId}`);
    if (
      existing.role === "admin" &&
      !existing.disabled &&
      rec.users.filter((u) => u.role === "admin" && !u.disabled && u.userId !== userId).length === 0
    ) {
      throw new NangoError("INVALID_STATE", "Cannot delete the last active admin");
    }
    this.persist({ ...rec, users: rec.users.filter((u) => u.userId !== userId) });
    this.invalidateTicketsForUser(userId);
  }

  verifyTokenIdentity(token: string | undefined | null): AuthIdentity | null {
    if (!token) return null;
    const rec = this.load();
    if (this.daemonToken && token.length === this.daemonToken.length) {
      if (timingSafeEqual(Buffer.from(token), Buffer.from(this.daemonToken))) {
        const primary = rec?.users.find((u) => u.role === "admin" && !u.disabled) ?? rec?.users[0];
        return {
          userId: primary?.userId ?? DEFAULT_USER_ID,
          email: primary?.email ?? "daemon@local",
          displayName: primary?.displayName ?? "Daemon",
          role: "admin",
          mustChangePassword: false,
        };
      }
    }
    if (!rec) return null;
    const payload = this.parseVerifiedPayload(token, rec.hmacSecret);
    if (!payload) return null;
    const now = Date.now();
    if (now > payload.exp) return null;
    if (rec.revokedSids?.some((r) => r.sid === payload.sid && r.exp > now)) return null;
    const user = rec.users.find((u) => u.userId === payload.uid);
    if (!user || user.disabled) return null;
    if (payload.iat < user.tokenValidAfter) return null;
    return {
      userId: user.userId,
      email: user.email,
      displayName: user.displayName,
      role: user.role,
      mustChangePassword: user.mustChangePassword,
    };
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

  // SECURITY: Short-lived single-use WS ticket so long-lived bearer tokens never appear in WS URLs.
  issueWsTicket(userId: string): { ticket: string; expiresInSec: number } {
    this.pruneExpiredTickets();
    const ticket = randomBytes(24).toString("base64url");
    this.wsTickets.set(ticket, { userId, exp: Date.now() + this.wsTicketTtlMs });
    return { ticket, expiresInSec: Math.ceil(this.wsTicketTtlMs / 1000) };
  }

  consumeWsTicket(ticket: string | undefined | null): AuthIdentity | null {
    if (!ticket) return null;
    this.pruneExpiredTickets();
    const entry = this.wsTickets.get(ticket);
    if (!entry) return null;
    // CONTRACT: Always single-use — delete before returning regardless of outcome.
    this.wsTickets.delete(ticket);
    if (Date.now() > entry.exp) return null;
    const rec = this.load();
    const user = rec?.users.find((u) => u.userId === entry.userId);
    if (!user || user.disabled || user.mustChangePassword) return null;
    return {
      userId: user.userId,
      email: user.email,
      displayName: user.displayName,
      role: user.role,
      mustChangePassword: user.mustChangePassword,
    };
  }

  private pruneExpiredTickets(): void {
    const now = Date.now();
    for (const [k, v] of this.wsTickets) {
      if (now > v.exp) this.wsTickets.delete(k);
    }
  }

  private invalidateTicketsForUser(userId: string): void {
    for (const [k, v] of this.wsTickets) {
      if (v.userId === userId) this.wsTickets.delete(k);
    }
  }

  private parseVerifiedPayload(
    token: string,
    hmacSecret: string,
  ): { sid: string; uid: string; iat: number; exp: number } | null {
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
        uid?: string;
        iat?: number;
        exp?: number;
      };
      if (
        !payload.sid ||
        !payload.uid ||
        typeof payload.iat !== "number" ||
        typeof payload.exp !== "number"
      ) {
        return null;
      }
      return { sid: payload.sid, uid: payload.uid, iat: payload.iat, exp: payload.exp };
    } catch {
      return null;
    }
  }

  private persist(record: StoredAuthRecord): void {
    writeAtomicFile(this.filePath, JSON.stringify(record, null, 2), {
      mode: 0o600,
      dirMode: 0o700,
    });
    this.cached = record;
  }

  private issueToken(hmacSecret: string, userId: string, iat = Date.now()): string {
    const payload = {
      sid: randomBytes(12).toString("hex"),
      uid: userId,
      iat,
      exp: iat + this.tokenTtlMs,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = createHmac("sha256", hmacSecret).update(payloadB64).digest("hex");
    return `${payloadB64}.${sig}`;
  }

  private load(): StoredAuthRecord | null {
    if (this.cached) return this.cached;
    if (!existsSync(this.filePath)) return null;
    const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<StoredAuthRecord>;
    if (parsed.version !== 2 || !Array.isArray(parsed.users) || !parsed.hmacSecret) {
      throw new NangoError(
        "INVALID_STATE",
        `Unsupported auth.json format at ${this.filePath}. Remove auth.json and re-initialize.`,
      );
    }
    this.cached = parsed as StoredAuthRecord;
    return this.cached;
  }
}
