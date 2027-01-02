// Uniform Sandbox contracts, output truncation, and host-path masking.
import type { SandboxOutputKind, SandboxOutputRef } from "@nango/shared";

export type SandboxMode = "wasm" | "opensandbox";
export type SandboxLanguage = "python" | "javascript";
export type SandboxTermination = "timeout" | "oom" | "signal" | "abort";

export interface SandboxRawOutput {
  kind: SandboxOutputKind;
  title?: string;
  name?: string;
  mimeType?: string;
  base64: string;
  rowCount?: number;
  columns?: string[];
  traceTypes?: string[];
}

export interface SandboxInput {
  code: string;
  language?: SandboxLanguage;
  packages?: string[];
  datasets?: string[];
  datasetMounts?: Record<string, string>;
  params?: Record<string, unknown>;
  inputFiles?: Record<string, Buffer>;
  timeoutMs?: number;
  maxMemoryMb?: number;
  sessionId?: string;
  userId?: string;
  signal?: AbortSignal;
}

export interface SandboxOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  truncated: boolean;
  termination?: SandboxTermination;
  emittedValues?: Record<string, unknown>;
  rawOutputs?: SandboxRawOutput[];
  outputs?: SandboxOutputRef[];
}

export interface SandboxStatus {
  mode: SandboxMode;
  ready: boolean;
  pyodideVersion?: string;
  runtimeDir?: string;
  cachedPackages: string[];
  endpoint?: string;
  image?: string;
  activeSessions?: number;
  error?: string;
}

export interface ISandboxAdapter {
  readonly mode: SandboxMode;
  isAvailable(): boolean;
  run(input: SandboxInput): Promise<SandboxOutput>;
}

const MAX_STREAM_CHARS = 512 * 1024;

export function truncateSandboxStream(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_STREAM_CHARS) return { text, truncated: false };
  return {
    text: `${text.slice(0, MAX_STREAM_CHARS)}\n...[truncated ${text.length - MAX_STREAM_CHARS} chars]`,
    truncated: true,
  };
}

export function maskSandboxOutput(text: string, sensitiveRoots: readonly string[]): string {
  let out = text.replace(/\/work\/tmp\/data\//g, "./tmp/data/");
  for (const root of sensitiveRoots) {
    if (!root) continue;
    const normalized = root.replace(/\\/g, "/");
    if (normalized) out = out.split(normalized).join("<workspace>");
    if (root !== normalized) out = out.split(root).join("<workspace>");
  }
  return out;
}
