// Shared Node-only filesystem & process helpers for kernel, domains, and runtime.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const SAFE_CHILD_ENV_KEYS: readonly string[] = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "SystemRoot",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "USER",
  "USERNAME",
  "SHELL",
  "APPDATA",
  "LOCALAPPDATA",
  "NODE_ENV",
  "PATHEXT",
  "WINDIR",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "SYSTEMDRIVE",
  "HOMEDRIVE",
  "HOMEPATH",
];

const DEFAULT_SAFE_ENV_SET = new Set(SAFE_CHILD_ENV_KEYS.map((k) => k.toUpperCase()));

export interface SafeChildEnvOptions {
  sourceEnv?: NodeJS.ProcessEnv;
  extraKeys?: readonly string[];
  overrides?: Record<string, string>;
}

// SECURITY: Strip ambient process.env secrets (API keys, tokens) before spawning child processes.
export function buildSafeChildEnv(opts?: SafeChildEnvOptions): Record<string, string> {
  const allowed = opts?.extraKeys?.length
    ? new Set([...DEFAULT_SAFE_ENV_SET, ...opts.extraKeys.map((k) => k.toUpperCase())])
    : DEFAULT_SAFE_ENV_SET;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts?.sourceEnv ?? process.env)) {
    if (v !== undefined && allowed.has(k.toUpperCase())) {
      env[k] = v;
    }
  }
  if (opts?.overrides) {
    Object.assign(env, opts.overrides);
  }
  return env;
}

export interface AtomicWriteOptions {
  mode?: number;
  dirMode?: number;
  preserveMode?: boolean;
}

export function writeAtomicFile(
  filePath: string,
  content: string | Uint8Array,
  opts?: AtomicWriteOptions,
): void {
  mkdirSync(dirname(filePath), {
    recursive: true,
    ...(opts?.dirMode !== undefined ? { mode: opts.dirMode } : {}),
  });
  let existingMode: number | undefined;
  if (opts?.preserveMode && opts.mode === undefined) {
    try {
      existingMode = statSync(filePath).mode & 0o777;
    } catch {
      // New file — let OS umask decide default mode.
    }
  }
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    if (typeof content === "string") {
      writeFileSync(
        tmp,
        content,
        opts?.mode !== undefined ? { encoding: "utf8", mode: opts.mode } : "utf8",
      );
    } else {
      writeFileSync(tmp, content, opts?.mode !== undefined ? { mode: opts.mode } : undefined);
    }
    if (existingMode !== undefined) {
      chmodSync(tmp, existingMode);
    }
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

export function killProcessTree(
  target: number | ChildProcess,
  opts?: { gracefulMs?: number },
): void {
  const child = typeof target === "number" ? undefined : target;
  const pid = typeof target === "number" ? target : target.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      return;
    }
    const signalTarget = (signal: NodeJS.Signals) => {
      try {
        process.kill(-pid, signal);
      } catch {
        try {
          if (child) child.kill(signal);
          else process.kill(pid, signal);
        } catch {
          // Process already exited.
        }
      }
    };
    const gracefulMs = opts?.gracefulMs ?? 0;
    if (gracefulMs > 0) {
      signalTarget("SIGTERM");
      const timer = setTimeout(() => signalTarget("SIGKILL"), gracefulMs);
      timer.unref();
    } else {
      signalTarget("SIGKILL");
    }
  } catch {
    // Process already exited.
  }
}
