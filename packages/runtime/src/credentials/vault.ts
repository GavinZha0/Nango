// Encrypted local credential vault (AES-256-GCM; master key abstracted for OS Keychain in P1.4).
// SECURITY: Never persist plaintext secrets into SQLite, ~/NangoSpace/, logs, or LLM context.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  NangoError,
  createId,
  type CreateCredentialRequest,
  type CredentialMetadata,
  type CredentialServiceType,
  type PublicCredentialRecord,
  type UpdateCredentialRequest,
} from "@nango/shared";

export interface MasterKeyProvider {
  getMasterKey(): Buffer;
}

// Dev/headless fallback master key stored in ~/.nango/.master.key (0600); Electron swaps in OS Keychain.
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
    mkdirSync(dirname(this.keyPath), { recursive: true });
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
  provider: string;
  ciphertext: string; // "v1:<ivHex>:<authTagHex>:<dataB64>"
  metadata: CredentialMetadata;
  createdAt: string;
  updatedAt: string;
}

function makePreview(secret: string): string {
  if (secret.length <= 4) return "••••";
  return `…${secret.slice(-4)}`;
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

  list(serviceType?: CredentialServiceType): PublicCredentialRecord[] {
    const all = [...this.entries.values()];
    const filtered = serviceType ? all.filter((e) => e.serviceType === serviceType) : all;
    return filtered.map((e) => this.toPublic(e));
  }

  getPublic(idOrName: string): PublicCredentialRecord | null {
    const entry = this.findEntry(idOrName);
    return entry ? this.toPublic(entry) : null;
  }

  create(req: CreateCredentialRequest): PublicCredentialRecord {
    const dup = [...this.entries.values()].find((e) => e.name === req.name);
    if (dup) {
      throw new NangoError("INVALID_STATE", `Credential named '${req.name}' already exists`);
    }
    const now = new Date().toISOString();
    const entry: StoredCredentialEntry = {
      id: createId("crd"),
      name: req.name,
      serviceType: req.serviceType,
      provider: req.provider,
      ciphertext: this.encrypt(req.secret),
      metadata: { ...(req.metadata ?? {}), keyPreview: makePreview(req.secret) },
      createdAt: now,
      updatedAt: now,
    };
    this.entries.set(entry.id, entry);
    this.save();
    return this.toPublic(entry);
  }

  update(id: string, req: UpdateCredentialRequest): PublicCredentialRecord {
    const existing = this.entries.get(id);
    if (!existing) throw new NangoError("NOT_FOUND", `Credential not found: ${id}`);
    if (req.name && req.name !== existing.name) {
      const dup = [...this.entries.values()].find((e) => e.name === req.name && e.id !== id);
      if (dup)
        throw new NangoError("INVALID_STATE", `Credential named '${req.name}' already exists`);
    }
    const updated: StoredCredentialEntry = {
      ...existing,
      name: req.name ?? existing.name,
      provider: req.provider ?? existing.provider,
      ciphertext: req.secret ? this.encrypt(req.secret) : existing.ciphertext,
      metadata: {
        ...existing.metadata,
        ...(req.metadata ?? {}),
        ...(req.secret ? { keyPreview: makePreview(req.secret) } : {}),
      },
      updatedAt: new Date().toISOString(),
    };
    this.entries.set(id, updated);
    this.save();
    return this.toPublic(updated);
  }

  delete(id: string): void {
    if (!this.entries.delete(id)) {
      throw new NangoError("NOT_FOUND", `Credential not found: ${id}`);
    }
    this.save();
  }

  // SECURITY: Server-internal secret resolution only — never expose over REST/WS.
  resolveSecret(idOrName: string): { record: PublicCredentialRecord; secret: string } | null {
    const entry = this.findEntry(idOrName);
    if (!entry) return null;
    return { record: this.toPublic(entry), secret: this.decrypt(entry.ciphertext) };
  }

  private findEntry(idOrName: string): StoredCredentialEntry | undefined {
    const direct = this.entries.get(idOrName);
    if (direct) return direct;
    return [...this.entries.values()].find((e) => e.name === idOrName);
  }

  private toPublic(e: StoredCredentialEntry): PublicCredentialRecord {
    return {
      id: e.id,
      name: e.name,
      serviceType: e.serviceType,
      provider: e.provider,
      metadata: e.metadata,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
    };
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
    for (const e of list) this.entries.set(e.id, e);
  }

  private save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.entries.values()], null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }
}
