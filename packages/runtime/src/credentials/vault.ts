// Encrypted local credential vault (AES-256-GCM; master key abstracted for OS Keychain).
// SECURITY: Never persist plaintext secrets into SQLite, ~/Nango/space/, logs, or LLM context.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  NangoError,
  createId,
  extractPrimarySecret,
  type CreateCredentialRequest,
  type CredentialAuthType,
  type CredentialMetadata,
  type CredentialServiceType,
  type PublicCredentialRecord,
  type UpdateCredentialRequest,
} from "@nango/shared";

export interface MasterKeyProvider {
  getMasterKey(): Buffer;
}

// Dev/headless fallback master key stored in <dataDir>/.master.key (0600); Electron swaps in OS Keychain.
export class FileMasterKeyProvider implements MasterKeyProvider {
  readonly keyPath: string;
  private cached: Buffer | null = null;

  constructor(dataDir: string) {
    this.keyPath = join(dataDir, ".master.key");
  }

  getMasterKey(): Buffer {
    if (this.cached) return this.cached;
    if (existsSync(this.keyPath)) {
      this.cached = Buffer.from(readFileSync(this.keyPath, "utf8").trim(), "hex");
      return this.cached;
    }
    mkdirSync(dirname(this.keyPath), { recursive: true, mode: 0o700 });
    const key = randomBytes(32);
    const tmp = `${this.keyPath}.${process.pid}.tmp`;
    writeFileSync(tmp, key.toString("hex"), { mode: 0o600 });
    renameSync(tmp, this.keyPath);
    this.cached = key;
    return key;
  }
}

interface StoredCredentialEntry {
  id: string;
  name: string;
  serviceType: CredentialServiceType;
  authType: CredentialAuthType;
  provider: string;
  ciphertext: string; // "v1:<ivHex>:<authTagHex>:<dataB64>" encrypting JSON payload
  metadata: CredentialMetadata;
  createdAt: string;
  updatedAt: string;
}

// SECURITY: Only sensitive secret fields are encrypted; non-sensitive fields stay plaintext in metadata.
const SECRET_PAYLOAD_KEYS = new Set([
  "key",
  "token",
  "password",
  "privateKey",
  "passphrase",
  "clientSecret",
  "accessToken",
  "refreshToken",
  "clientKeyPem",
  "secret",
]);

function extractSecretFields(payload: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (SECRET_PAYLOAD_KEYS.has(k) && v) out[k] = v;
  }
  return out;
}

function mergePublicAndSecretFields(
  metadata: CredentialMetadata,
  secrets: Record<string, string>,
): Record<string, string> {
  return {
    ...(metadata.headerName ? { headerName: metadata.headerName } : {}),
    ...(metadata.username ? { username: metadata.username } : {}),
    ...(metadata.clientId ? { clientId: metadata.clientId } : {}),
    ...(metadata.tokenUrl ? { tokenUrl: metadata.tokenUrl } : {}),
    ...secrets,
  };
}

function makePreview(authType: CredentialAuthType, secrets: Record<string, string>): string {
  if (authType === "none") return "No Auth";
  const secret = extractPrimarySecret(authType, secrets);
  if (!secret) return "—";
  if (authType === "private_key") return "PEM Key";
  if (secret.length <= 4) return "••••";
  return `…${secret.slice(-4)}`;
}

function derivePublicMetadata(
  base: CredentialMetadata | undefined,
  authType: CredentialAuthType,
  payload: Record<string, string>,
  secrets: Record<string, string>,
): CredentialMetadata {
  const next: CredentialMetadata = { ...(base ?? {}) };
  if ("headerName" in payload) {
    if (payload.headerName) next.headerName = payload.headerName;
    else delete next.headerName;
  }
  if ("username" in payload) {
    if (payload.username) next.username = payload.username;
    else delete next.username;
  }
  if ("clientId" in payload) {
    if (payload.clientId) next.clientId = payload.clientId;
    else delete next.clientId;
  }
  if ("tokenUrl" in payload) {
    if (payload.tokenUrl) next.tokenUrl = payload.tokenUrl;
    else delete next.tokenUrl;
  }
  next.keyPreview = makePreview(authType, secrets);
  return next;
}

export class CredentialVault {
  readonly filePath: string;
  private readonly keyProvider: MasterKeyProvider;
  private entries = new Map<string, StoredCredentialEntry>();

  constructor(dataDir: string, keyProvider?: MasterKeyProvider) {
    this.filePath = join(dataDir, "credentials.enc");
    this.keyProvider = keyProvider ?? new FileMasterKeyProvider(dataDir);
    this.load();
  }

  list(serviceType?: CredentialServiceType, userId?: string): PublicCredentialRecord[] {
    const all = [...this.entries.values()].filter(
      (e) => !e.metadata.ownerUserId || (userId !== undefined && e.metadata.ownerUserId === userId),
    );
    const filtered = serviceType ? all.filter((e) => e.serviceType === serviceType) : all;
    return filtered.map((e) => this.toPublic(e));
  }

  getPublic(idOrName: string, userId?: string): PublicCredentialRecord | null {
    const entry = this.findEntry(idOrName, userId);
    return entry ? this.toPublic(entry) : null;
  }

  create(req: CreateCredentialRequest): PublicCredentialRecord {
    const owner = req.metadata?.ownerUserId ?? "";
    const dup = [...this.entries.values()].find(
      (e) => e.name === req.name && (e.metadata.ownerUserId ?? "") === owner,
    );
    if (dup) {
      throw new NangoError("INVALID_STATE", `Credential named '${req.name}' already exists`);
    }
    const now = new Date().toISOString();
    const payload = req.payload ?? {};
    const secrets = extractSecretFields(payload);
    const entry: StoredCredentialEntry = {
      id: createId("crd"),
      name: req.name,
      serviceType: req.serviceType,
      authType: req.authType,
      provider: req.provider,
      ciphertext: this.encrypt(JSON.stringify(secrets)),
      metadata: derivePublicMetadata(req.metadata, req.authType, payload, secrets),
      createdAt: now,
      updatedAt: now,
    };
    this.entries.set(entry.id, entry);
    this.save();
    return this.toPublic(entry);
  }

  update(id: string, req: UpdateCredentialRequest, userId?: string): PublicCredentialRecord {
    const existing = this.entries.get(id);
    if (!existing) throw new NangoError("NOT_FOUND", `Credential not found: ${id}`);
    if (existing.metadata.ownerUserId && existing.metadata.ownerUserId !== userId) {
      throw new NangoError(
        "POLICY_DENIED",
        `Personal credential '${existing.name}' belongs to another user`,
      );
    }
    const nextOwner = req.metadata?.ownerUserId ?? existing.metadata.ownerUserId ?? "";
    if (nextOwner && userId !== undefined && nextOwner !== userId) {
      throw new NangoError("POLICY_DENIED", "Cannot assign personal credential to another user");
    }
    if (req.name && req.name !== existing.name) {
      const dup = [...this.entries.values()].find(
        (e) => e.name === req.name && (e.metadata.ownerUserId ?? "") === nextOwner && e.id !== id,
      );
      if (dup) {
        throw new NangoError("INVALID_STATE", `Credential named '${req.name}' already exists`);
      }
    }
    const nextAuthType = req.authType ?? existing.authType;
    const prevSecrets = this.decryptPayload(existing.ciphertext);
    const incomingSecrets = req.payload ? extractSecretFields(req.payload) : {};
    const nextSecrets =
      nextAuthType === "none"
        ? {}
        : req.authType && req.authType !== existing.authType
          ? incomingSecrets
          : { ...prevSecrets, ...incomingSecrets };
    const updated: StoredCredentialEntry = {
      ...existing,
      name: req.name ?? existing.name,
      authType: nextAuthType,
      provider: req.provider ?? existing.provider,
      ciphertext:
        Object.keys(incomingSecrets).length > 0 || req.authType
          ? this.encrypt(JSON.stringify(nextSecrets))
          : existing.ciphertext,
      metadata: derivePublicMetadata(
        { ...existing.metadata, ...(req.metadata ?? {}) },
        nextAuthType,
        req.payload ?? {},
        nextSecrets,
      ),
      updatedAt: new Date().toISOString(),
    };
    this.entries.set(id, updated);
    this.save();
    return this.toPublic(updated);
  }

  delete(id: string, userId?: string): void {
    const existing = this.entries.get(id);
    if (!existing) {
      throw new NangoError("NOT_FOUND", `Credential not found: ${id}`);
    }
    if (existing.metadata.ownerUserId && existing.metadata.ownerUserId !== userId) {
      throw new NangoError(
        "POLICY_DENIED",
        `Personal credential '${existing.name}' belongs to another user`,
      );
    }
    this.entries.delete(id);
    this.save();
  }

  // SECURITY: Server-internal secret resolution with serviceType and fail-closed ownerUserId isolation.
  resolveSecret(
    idOrName: string,
    opts?: { allowedServiceTypes?: readonly CredentialServiceType[]; userId?: string },
  ): {
    record: PublicCredentialRecord;
    secret: string;
    payload: Record<string, string>;
  } | null {
    const entry = this.findEntry(idOrName, opts?.userId);
    if (!entry) return null;
    if (opts?.allowedServiceTypes && !opts.allowedServiceTypes.includes(entry.serviceType)) {
      throw new NangoError(
        "POLICY_DENIED",
        `Credential '${entry.name}' (${entry.serviceType}) is not allowed for this service`,
      );
    }
    if (entry.metadata.ownerUserId && entry.metadata.ownerUserId !== opts?.userId) {
      throw new NangoError(
        "POLICY_DENIED",
        `Personal credential '${entry.name}' belongs to another user`,
      );
    }
    const secrets = this.decryptPayload(entry.ciphertext);
    const payload = mergePublicAndSecretFields(entry.metadata, secrets);
    const secret = extractPrimarySecret(entry.authType, secrets);
    return { record: this.toPublic(entry), secret, payload };
  }

  // Persists refreshed dynamic tokens (e.g. OAuth 2.1 PKCE) without altering non-token fields.
  updateSecretPayload(
    id: string,
    secretPatch: Record<string, string>,
    metadataPatch?: Partial<CredentialMetadata>,
  ): PublicCredentialRecord {
    const existing = this.entries.get(id);
    if (!existing) throw new NangoError("NOT_FOUND", `Credential not found: ${id}`);
    const mergedSecrets = { ...this.decryptPayload(existing.ciphertext), ...secretPatch };
    const nextMeta: CredentialMetadata = {
      ...existing.metadata,
      ...(metadataPatch ?? {}),
      keyPreview: makePreview(existing.authType, mergedSecrets),
    };
    const updated: StoredCredentialEntry = {
      ...existing,
      ciphertext: this.encrypt(JSON.stringify(mergedSecrets)),
      metadata: nextMeta,
      updatedAt: new Date().toISOString(),
    };
    this.entries.set(id, updated);
    this.save();
    return this.toPublic(updated);
  }

  // Returns decrypted secret strings for SecretRedactor scrubbing (server-internal only).
  getActiveSecrets(): string[] {
    const values: string[] = [];
    for (const entry of this.entries.values()) {
      const secrets = this.decryptPayload(entry.ciphertext);
      for (const v of Object.values(secrets)) {
        if (v && v.length >= 6) values.push(v);
      }
    }
    return values;
  }

  // SECURITY: Only called by POST /api/credentials/unlock after re-verifying login password.
  unlockAll(
    userId?: string,
    opts?: { includeShared?: boolean },
  ): Record<string, Record<string, string>> {
    const includeShared = opts?.includeShared ?? true;
    const out: Record<string, Record<string, string>> = {};
    for (const entry of this.entries.values()) {
      const isShared = !entry.metadata.ownerUserId;
      if (isShared) {
        if (!includeShared) continue;
      } else if (entry.metadata.ownerUserId !== userId) {
        continue;
      }
      out[entry.id] = mergePublicAndSecretFields(
        entry.metadata,
        this.decryptPayload(entry.ciphertext),
      );
    }
    return out;
  }

  // Prefer the caller's own personal credential, fall back to shared, then surface foreign personal match for denial.
  private findEntry(idOrName: string, userId?: string): StoredCredentialEntry | undefined {
    const direct = this.entries.get(idOrName);
    if (direct) return direct;
    let shared: StoredCredentialEntry | undefined;
    let foreign: StoredCredentialEntry | undefined;
    for (const e of this.entries.values()) {
      if (e.name !== idOrName) continue;
      if (userId !== undefined && e.metadata.ownerUserId === userId) return e;
      if (!e.metadata.ownerUserId) shared = e;
      else foreign ??= e;
    }
    return shared ?? foreign;
  }

  private toPublic(e: StoredCredentialEntry): PublicCredentialRecord {
    return {
      id: e.id,
      name: e.name,
      serviceType: e.serviceType,
      authType: e.authType,
      provider: e.provider,
      metadata: e.metadata,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
    };
  }

  private decryptPayload(ciphertext: string): Record<string, string> {
    return JSON.parse(this.decrypt(ciphertext)) as Record<string, string>;
  }

  private encrypt(plaintext: string): string {
    const key = this.keyProvider.getMasterKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("base64")}`;
  }

  private decrypt(payload: string): string {
    const parts = payload.split(":");
    if (parts.length !== 4 || parts[0] !== "v1") {
      throw new NangoError("INTERNAL", "Corrupted credential ciphertext format");
    }
    const [, ivHex, tagHex, dataB64] = parts;
    const key = this.keyProvider.getMasterKey();
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex!, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex!, "hex"));
    const dec = Buffer.concat([decipher.update(Buffer.from(dataB64!, "base64")), decipher.final()]);
    return dec.toString("utf8");
  }

  private load(): void {
    this.entries.clear();
    if (!existsSync(this.filePath)) return;
    const list = JSON.parse(readFileSync(this.filePath, "utf8")) as StoredCredentialEntry[];
    for (const e of list) {
      if (e.authType) this.entries.set(e.id, e);
    }
  }

  private save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.entries.values()], null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }
}
