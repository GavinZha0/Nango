/**
 * System-level resource bounds for the SSH execution path.
 *
 * See docs/ssh.md.
 */

import "server-only";

import { getConfigMs, getConfigNumber } from "@/lib/config";

const DEFAULT_EXEC_TIMEOUT_S = 60;
const CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576; // 1 MiB per stream
const MAX_COMMAND_CHARS = 20_000;
const DEFAULT_SFTP_MAX_BYTES = 104_857_600; // 100 MiB per SFTP transfer
const POOL_IDLE_TIMEOUT_MS = 180_000; // 3 min idle eviction
const MAX_SESSIONS_PER_SERVER = 10;

export interface SshLimits {
  /** Wall-clock cap on a single command execution. */
  execTimeoutMs: number;
  /** TCP + handshake budget before connect() rejects. */
  connectTimeoutMs: number;
  /** Per-stream (stdout / stderr) byte cap. */
  maxOutputBytes: number;
  /** Max assembled SSH wire command length in characters. */
  maxCommandChars: number;
  /** Max single-file size in bytes for SFTP upload/download. */
  sftpMaxBytes: number;
  /** Idle TTL before an unused pooled SSH connection is disposed. */
  poolIdleTimeoutMs: number;
  /** Max concurrent sessions per server. */
  maxSessionsPerServer: number;
}

export function getSshLimits(): SshLimits {
  return {
    execTimeoutMs: getConfigMs("ssh.exec_timeout", DEFAULT_EXEC_TIMEOUT_S),
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    maxOutputBytes: getConfigNumber("ssh.max_output_bytes", DEFAULT_MAX_OUTPUT_BYTES),
    maxCommandChars: MAX_COMMAND_CHARS,
    sftpMaxBytes: getConfigNumber("ssh.sftp_max_bytes", DEFAULT_SFTP_MAX_BYTES),
    poolIdleTimeoutMs: POOL_IDLE_TIMEOUT_MS,
    maxSessionsPerServer: MAX_SESSIONS_PER_SERVER,
  };
}

/** Test seam: no-op now (config service handles caching). */
export function __resetSshLimitsCache(): void {
  // Kept for backward compat with existing tests.
}
