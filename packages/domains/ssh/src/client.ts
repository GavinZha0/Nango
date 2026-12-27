// Pooled ssh2 client with strict host-key pinning, channel-scoped cancel/timeout, stdin, and SFTP.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { NangoError } from "@nango/shared";
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from "ssh2";

export type SshAuthMaterial =
  | { kind: "password"; username: string; password: string }
  | { kind: "privateKey"; username: string; privateKey: string; passphrase?: string };

export interface SshConnectionTarget {
  hostId?: string;
  host: string;
  port: number;
  knownHostFingerprint: string | null;
  loginShell?: boolean;
}

export interface SshExecOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  stdin?: string;
  signal?: AbortSignal;
}

export interface SshExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  truncated: boolean;
}

export interface SshVerifyResult {
  ok: boolean;
  fingerprint: string | null;
  fingerprintChanged: boolean;
  previousFingerprint: string | null;
  latencyMs: number;
  error?: string;
}

export interface SshSftpOptions {
  timeoutMs?: number;
  maxFileBytes?: number;
  signal?: AbortSignal;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 12_000;
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_MAX_SFTP_BYTES = 20 * 1024 * 1024;
const DEFAULT_POOL_IDLE_MS = 120_000;
const MAX_WIRE_COMMAND_CHARS = 20_000;
const MAX_CONCURRENT_PER_HOST = 4;

export function normalizeFingerprint(fp: string): string {
  return fp.trim().replace(/=+$/, "");
}

export function computeHostKeyFingerprint(key: Buffer): string {
  const b64 = createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
  return `SHA256:${b64}`;
}

export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function composeWireCommand(command: string, loginShell = true): string {
  return loginShell ? `bash -lc ${shellSingleQuote(command)}` : command;
}

// Wrap bash script body in a compound group with /dev/null stdin so inner commands cannot eat script lines.
export function wrapBashScriptForStdin(script: string): string {
  const clean = script.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  return `{\n${clean}\n} < /dev/null\n`;
}

function configDigest(target: SshConnectionTarget, auth: SshAuthMaterial): string {
  const h = createHash("sha256");
  h.update(
    `${target.host}:${target.port}:${normalizeFingerprint(target.knownHostFingerprint ?? "")}:`,
  );
  if (auth.kind === "password") {
    h.update(`pw:${auth.username}:${auth.password}`);
  } else {
    h.update(`pk:${auth.username}:${auth.privateKey}:${auth.passphrase ?? ""}`);
  }
  return h.digest("hex");
}

function buildConnectConfig(
  target: SshConnectionTarget,
  auth: SshAuthMaterial,
  hostVerifier: (key: Buffer) => boolean,
): ConnectConfig {
  const base: ConnectConfig = {
    host: target.host,
    port: target.port,
    username: auth.username,
    readyTimeout: DEFAULT_CONNECT_TIMEOUT_MS,
    keepaliveInterval: 15_000,
    keepaliveCountMax: 3,
    hostVerifier,
  };
  if (auth.kind === "password") {
    return { ...base, password: auth.password };
  }
  return {
    ...base,
    privateKey: auth.privateKey,
    ...(auth.passphrase ? { passphrase: auth.passphrase } : {}),
  };
}

function connectOnce(cfg: ConnectConfig): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) {
        try {
          client.end();
        } catch {
          // ignore
        }
        reject(err);
      } else {
        resolve(client);
      }
    };
    client.once("ready", () => finish());
    client.once("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    client.once("close", () => finish(new Error("SSH connection closed before ready")));
    client.connect(cfg);
  });
}

interface PoolEntry {
  client: Client;
  digest: string;
  activeCount: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

export class SshConnectionPool {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly pending = new Map<string, Promise<PoolEntry>>();

  evict(hostId: string): void {
    const entry = this.entries.get(hostId);
    if (!entry) return;
    this.entries.delete(hostId);
    entry.closed = true;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    try {
      entry.client.end();
    } catch {
      // ignore
    }
  }

  closeAll(): void {
    for (const id of [...this.entries.keys()]) {
      this.evict(id);
    }
  }

  async verifyConnection(
    target: SshConnectionTarget,
    auth: SshAuthMaterial,
  ): Promise<SshVerifyResult> {
    const startedAt = Date.now();
    const expected = target.knownHostFingerprint
      ? normalizeFingerprint(target.knownHostFingerprint)
      : null;
    let captured: string | null = null;
    let mismatched = false;

    const cfg = buildConnectConfig(target, auth, (key: Buffer) => {
      captured = computeHostKeyFingerprint(key);
      if (expected && captured !== expected) {
        mismatched = true;
        return false;
      }
      return true;
    });

    try {
      const client = await connectOnce(cfg);
      client.end();
      return {
        ok: true,
        fingerprint: captured,
        fingerprintChanged: false,
        previousFingerprint: expected,
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      if (mismatched) {
        return {
          ok: false,
          fingerprint: captured,
          fingerprintChanged: true,
          previousFingerprint: expected,
          latencyMs: Date.now() - startedAt,
          error: `Host key changed: expected ${expected}, got ${captured}`,
        };
      }
      return {
        ok: false,
        fingerprint: captured,
        fingerprintChanged: false,
        previousFingerprint: expected,
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async acquire(target: SshConnectionTarget, auth: SshAuthMaterial): Promise<PoolEntry> {
    // SECURITY: Runtime execution strictly requires a pinned host fingerprint before auth.
    const expected = target.knownHostFingerprint
      ? normalizeFingerprint(target.knownHostFingerprint)
      : null;
    if (!expected) {
      throw new NangoError(
        "POLICY_DENIED",
        `SSH host '${target.host}' has no pinned knownHostFingerprint; verify connection in SSH settings first.`,
      );
    }

    const key = target.hostId ?? `${target.host}:${target.port}`;
    const digest = configDigest(target, auth);
    const existing = this.entries.get(key);
    if (existing && !existing.closed && existing.digest === digest) {
      if (existing.activeCount >= MAX_CONCURRENT_PER_HOST) {
        throw new NangoError(
          "INVALID_STATE",
          `SSH host '${key}' reached max concurrency (${MAX_CONCURRENT_PER_HOST}).`,
        );
      }
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = null;
      }
      existing.activeCount++;
      return existing;
    }
    if (existing) this.evict(key);

    const inflight = this.pending.get(key);
    if (inflight) {
      const entry = await inflight;
      if (!entry.closed && entry.digest === digest) {
        if (entry.activeCount >= MAX_CONCURRENT_PER_HOST) {
          throw new NangoError(
            "INVALID_STATE",
            `SSH host '${key}' reached max concurrency (${MAX_CONCURRENT_PER_HOST}).`,
          );
        }
        entry.activeCount++;
        return entry;
      }
    }

    let mismatchedActual: string | null = null;
    const cfg = buildConnectConfig(target, auth, (rawKey: Buffer) => {
      const actual = computeHostKeyFingerprint(rawKey);
      if (actual !== expected) {
        mismatchedActual = actual;
        return false;
      }
      return true;
    });

    const p = connectOnce(cfg)
      .then((client) => {
        const entry: PoolEntry = {
          client,
          digest,
          activeCount: 1,
          idleTimer: null,
          closed: false,
        };
        const cleanup = () => {
          entry.closed = true;
          if (entry.idleTimer) clearTimeout(entry.idleTimer);
          if (this.entries.get(key) === entry) this.entries.delete(key);
        };
        client.once("close", cleanup);
        client.once("error", cleanup);
        this.entries.set(key, entry);
        return entry;
      })
      .catch((err) => {
        if (mismatchedActual) {
          throw new NangoError(
            "POLICY_DENIED",
            `SSH host-key mismatch on ${target.host}: expected ${expected}, got ${mismatchedActual}.`,
          );
        }
        throw new NangoError(
          "INTERNAL",
          `SSH connect to ${target.host}:${target.port} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        this.pending.delete(key);
      });

    this.pending.set(key, p);
    return p;
  }

  private release(hostKey: string, entry: PoolEntry, destroy = false): void {
    entry.activeCount = Math.max(0, entry.activeCount - 1);
    if (destroy || entry.closed) {
      if (entry.activeCount === 0) this.evict(hostKey);
      return;
    }
    if (entry.activeCount === 0) {
      entry.idleTimer = setTimeout(() => this.evict(hostKey), DEFAULT_POOL_IDLE_MS);
      entry.idleTimer.unref();
    }
  }

  async execCommand(
    target: SshConnectionTarget,
    auth: SshAuthMaterial,
    command: string,
    opts: SshExecOptions = {},
  ): Promise<SshExecResult> {
    if (opts.signal?.aborted) {
      throw new NangoError("ABORTED", "SSH command aborted before execution.");
    }
    const wireCommand = composeWireCommand(command, target.loginShell ?? true);
    if (wireCommand.length > MAX_WIRE_COMMAND_CHARS) {
      throw new NangoError(
        "INVALID_STATE",
        `SSH wire command exceeds ${MAX_WIRE_COMMAND_CHARS} characters.`,
      );
    }

    const hostKey = target.hostId ?? `${target.host}:${target.port}`;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const startedAt = Date.now();
    const entry = await this.acquire(target, auth);

    let activeChannel: ClientChannel | null = null;
    let timedOut = false;
    let aborted = false;

    try {
      return await new Promise<SshExecResult>((resolve, reject) => {
        let settled = false;
        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let outBytes = 0;
        let errBytes = 0;
        let truncated = false;

        const finish = (err: Error | null, res?: SshExecResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", onAbort);
          entry.client.removeListener("close", onClientClose);
          if (err) reject(err);
          else resolve(res!);
        };

        const onClientClose = () => {
          finish(
            new NangoError("INTERNAL", `SSH connection closed unexpectedly on ${target.host}.`),
          );
        };
        entry.client.once("close", onClientClose);

        // Close only this call's channel so sibling concurrent calls on the pooled connection keep running.
        const closeChannel = () => {
          try {
            activeChannel?.close();
          } catch {
            // ignore
          }
        };

        const onAbort = () => {
          aborted = true;
          closeChannel();
          finish(null, {
            stdout: Buffer.concat(outChunks).toString("utf8"),
            stderr: Buffer.concat(errChunks).toString("utf8"),
            exitCode: null,
            signal: "ABORTED",
            durationMs: Date.now() - startedAt,
            truncated,
          });
        };
        opts.signal?.addEventListener("abort", onAbort, { once: true });

        const timer = setTimeout(() => {
          timedOut = true;
          closeChannel();
          finish(
            new NangoError(
              "ABORTED",
              `SSH command timed out after ${Math.round(timeoutMs / 1000)}s on ${target.host}.`,
            ),
          );
        }, timeoutMs);

        entry.client.exec(wireCommand, (execErr, channel) => {
          if (execErr) {
            finish(
              new NangoError("INTERNAL", `SSH exec failed on ${target.host}: ${execErr.message}`),
            );
            return;
          }
          activeChannel = channel;
          if (aborted || timedOut) {
            closeChannel();
            return;
          }

          channel.on("data", (chunk: Buffer) => {
            if (outBytes >= maxBytes) {
              truncated = true;
              return;
            }
            const remaining = maxBytes - outBytes;
            if (chunk.length > remaining) {
              outChunks.push(chunk.subarray(0, remaining));
              outBytes += remaining;
              truncated = true;
            } else {
              outChunks.push(chunk);
              outBytes += chunk.length;
            }
          });

          channel.stderr.on("data", (chunk: Buffer) => {
            if (errBytes >= maxBytes) {
              truncated = true;
              return;
            }
            const remaining = maxBytes - errBytes;
            if (chunk.length > remaining) {
              errChunks.push(chunk.subarray(0, remaining));
              errBytes += remaining;
              truncated = true;
            } else {
              errChunks.push(chunk);
              errBytes += chunk.length;
            }
          });

          channel.once("close", (code: number | null, signalName?: string) => {
            finish(null, {
              stdout: Buffer.concat(outChunks).toString("utf8"),
              stderr: Buffer.concat(errChunks).toString("utf8"),
              exitCode: typeof code === "number" ? code : null,
              signal: signalName ?? null,
              durationMs: Date.now() - startedAt,
              truncated,
            });
          });

          if (opts.stdin !== undefined) {
            channel.end(opts.stdin, "utf8");
          } else {
            channel.end();
          }
        });
      });
    } finally {
      this.release(hostKey, entry, timedOut || aborted);
    }
  }

  async pullFile(
    target: SshConnectionTarget,
    auth: SshAuthMaterial,
    remotePath: string,
    localPath: string,
    opts: SshSftpOptions = {},
  ): Promise<{ bytes: number; durationMs: number }> {
    const startedAt = Date.now();
    const maxBytes = opts.maxFileBytes ?? DEFAULT_MAX_SFTP_BYTES;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const hostKey = target.hostId ?? `${target.host}:${target.port}`;
    const entry = await this.acquire(target, auth);
    let sftpRef: SFTPWrapper | null = null;
    let failed = false;

    try {
      await mkdir(dirname(localPath), { recursive: true });
      const bytes = await new Promise<number>((resolve, reject) => {
        let settled = false;
        const done = (err: Error | null, total = 0) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", onAbort);
          try {
            sftpRef?.end();
          } catch {
            // ignore
          }
          if (err) reject(err);
          else resolve(total);
        };
        const onAbort = () => done(new NangoError("ABORTED", "SFTP pull aborted."));
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(
          () => done(new NangoError("ABORTED", `SFTP pull timed out after ${timeoutMs}ms.`)),
          timeoutMs,
        );

        entry.client.sftp((sftpErr, sftp) => {
          if (sftpErr)
            return done(new NangoError("INTERNAL", `SFTP init failed: ${sftpErr.message}`));
          sftpRef = sftp;
          sftp.stat(remotePath, (stErr, attrs) => {
            if (stErr)
              return done(new NangoError("NOT_FOUND", `Remote file error: ${stErr.message}`));
            if (attrs.size > maxBytes) {
              return done(
                new NangoError(
                  "INVALID_STATE",
                  `Remote file (${attrs.size} bytes) exceeds SFTP limit (${maxBytes} bytes).`,
                ),
              );
            }
            const reader = sftp.createReadStream(remotePath);
            const writer = createWriteStream(localPath);
            let total = 0;
            reader.on("data", (chunk: Buffer) => {
              total += chunk.length;
              if (total > maxBytes) {
                reader.destroy(
                  new NangoError("INVALID_STATE", "Remote file exceeded SFTP size limit."),
                );
              }
            });
            reader.once("error", (e: unknown) =>
              done(e instanceof Error ? e : new Error(String(e))),
            );
            writer.once("error", (e: unknown) =>
              done(e instanceof Error ? e : new Error(String(e))),
            );
            writer.once("finish", () => done(null, total));
            reader.pipe(writer);
          });
        });
      });
      return { bytes, durationMs: Date.now() - startedAt };
    } catch (err) {
      failed = true;
      await unlink(localPath).catch(() => {});
      throw err;
    } finally {
      this.release(hostKey, entry, failed);
    }
  }

  async pushFile(
    target: SshConnectionTarget,
    auth: SshAuthMaterial,
    localPath: string,
    remotePath: string,
    opts: SshSftpOptions = {},
  ): Promise<{ bytes: number; durationMs: number }> {
    const startedAt = Date.now();
    const maxBytes = opts.maxFileBytes ?? DEFAULT_MAX_SFTP_BYTES;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const info = await stat(localPath);
    if (!info.isFile()) {
      throw new NangoError("INVALID_STATE", `Local path is not a file: '${localPath}'`);
    }
    if (info.size > maxBytes) {
      throw new NangoError(
        "INVALID_STATE",
        `Local file (${info.size} bytes) exceeds SFTP limit (${maxBytes} bytes).`,
      );
    }

    const hostKey = target.hostId ?? `${target.host}:${target.port}`;
    const entry = await this.acquire(target, auth);
    let sftpRef: SFTPWrapper | null = null;
    let failed = false;

    try {
      const bytes = await new Promise<number>((resolve, reject) => {
        let settled = false;
        const done = (err: Error | null, total = 0) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", onAbort);
          try {
            sftpRef?.end();
          } catch {
            // ignore
          }
          if (err) reject(err);
          else resolve(total);
        };
        const onAbort = () => done(new NangoError("ABORTED", "SFTP push aborted."));
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(
          () => done(new NangoError("ABORTED", `SFTP push timed out after ${timeoutMs}ms.`)),
          timeoutMs,
        );

        entry.client.sftp((sftpErr, sftp) => {
          if (sftpErr)
            return done(new NangoError("INTERNAL", `SFTP init failed: ${sftpErr.message}`));
          sftpRef = sftp;
          const reader = createReadStream(localPath);
          const writer = sftp.createWriteStream(remotePath);
          let total = 0;
          reader.on("data", (chunk: Buffer | string) => {
            total += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
          });
          reader.once("error", (e: unknown) => done(e instanceof Error ? e : new Error(String(e))));
          writer.once("error", (e: unknown) => done(e instanceof Error ? e : new Error(String(e))));
          writer.once("close", () => done(null, total));
          reader.pipe(writer);
        });
      });
      return { bytes, durationMs: Date.now() - startedAt };
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      this.release(hostKey, entry, failed);
    }
  }
}
