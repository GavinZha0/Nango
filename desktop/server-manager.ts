/**
 * Bundled Node 24 LTS migration runner and Next.js standalone (`server.js`)
 * supervisor for Nango Desktop.
 *
 * Responsibilities:
 * - Ensure all writable desktop directories exist under `userData` and `Documents/nango_space`
 * - Assemble the desktop environment variables (explicitly overriding auth, DB, and loopback proxy bypass)
 * - Execute `docker/migrate.mjs` idempotently before booting Next.js
 * - Supervise `.next/standalone/server.js` with readiness probing and exponential backoff crash recovery
 * - Gracefully terminate `server.js` on shutdown so `instrumentation.ts` reaps all `stdio` MCP trees
 *
 * See docs/desktop-architecture.md.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DesktopSecrets } from "./keyring";

const execFileAsync = promisify(execFile);

export const MAX_SERVER_CRASH_RESTARTS = 3;
export const DEFAULT_SERVER_READY_TIMEOUT_MS = 60_000;
const SERVER_LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOGIN_SHELL_PATH_MARKER = "__NANGO_PATH__";
const LOGIN_SHELL_PROBE_TIMEOUT_MS = 2_500;

/**
 * Deduplicate and merge PATH segments while preserving order.
 */
export function mergePathEntries(
  primaryPath: string | undefined,
  extraEntries: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  const isWin = platform === "win32";
  const sep = isWin ? ";" : ":";
  const seen = new Set<string>();
  const result: string[] = [];

  const pushEntry = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = isWin ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    result.push(trimmed);
  };

  if (primaryPath) {
    for (const part of primaryPath.split(sep)) {
      pushEntry(part);
    }
  }
  for (const part of extraEntries) {
    for (const seg of part.split(sep)) {
      pushEntry(seg);
    }
  }
  return result.join(sep);
}

/**
 * Candidate user-level binary directories that GUI-launched desktop apps often
 * miss (e.g. Homebrew on Apple Silicon, `uv`/`uvx` in `~/.local/bin`, Cargo, Git).
 */
export function getCommonHostBinDirs(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
  homeDir: string = os.homedir(),
): string[] {
  if (platform === "win32") {
    const profile = env.USERPROFILE || homeDir;
    const programFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files";
    const dirs: string[] = [];
    if (profile) {
      dirs.push(
        path.win32.join(profile, ".local", "bin"),
        path.win32.join(profile, ".cargo", "bin"),
        path.win32.join(profile, "scoop", "shims"),
      );
    }
    dirs.push(
      path.win32.join(programFiles, "Git", "cmd"),
      path.win32.join(programFiles, "Git", "bin"),
    );
    return dirs;
  }

  const home = env.HOME || homeDir;
  const dirs: string[] =
    platform === "darwin"
      ? ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin"]
      : ["/usr/local/bin"];
  if (home) {
    dirs.push(
      path.posix.join(home, ".local", "bin"),
      path.posix.join(home, ".cargo", "bin"),
      path.posix.join(home, ".bun", "bin"),
      path.posix.join(home, "go", "bin"),
    );
  }
  return dirs;
}

/**
 * Merge inherited PATH, optional probed login-shell PATH, and existing common
 * host binary directories into a single deduplicated PATH string.
 */
export function resolveDesktopHostPath(opts: {
  existingPath?: string;
  loginShellPath?: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  exists?: (targetPath: string) => boolean;
}): string {
  const platform = opts.platform ?? process.platform;
  const checkExists = opts.exists ?? ((p: string) => fs.existsSync(p));
  const commonDirs = getCommonHostBinDirs(
    platform,
    opts.env,
    opts.homeDir,
  ).filter((dir) => {
    try {
      return checkExists(dir);
    } catch {
      return false;
    }
  });
  return mergePathEntries(
    opts.existingPath,
    [...(opts.loginShellPath ? [opts.loginShellPath] : []), ...commonDirs],
    platform,
  );
}

/**
 * Probe the user's POSIX login shell once on macOS/Linux so GUI-launched
 * Electron apps inherit Homebrew, pyenv, nvm, and `~/.local/bin` (`uvx`).
 */
export async function probePosixLoginShellPath(
  shellBin?: string,
  timeoutMs: number = LOGIN_SHELL_PROBE_TIMEOUT_MS,
): Promise<string | undefined> {
  if (process.platform === "win32") return undefined;
  const shell = shellBin?.trim() || process.env.SHELL?.trim() || "/bin/zsh";
  try {
    const { stdout } = await execFileAsync(
      shell,
      [
        "-ilc",
        `printf '${LOGIN_SHELL_PATH_MARKER}%s${LOGIN_SHELL_PATH_MARKER}' "$PATH"`,
      ],
      {
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
      },
    );
    const start = stdout.indexOf(LOGIN_SHELL_PATH_MARKER);
    if (start === -1) return undefined;
    const contentStart = start + LOGIN_SHELL_PATH_MARKER.length;
    const end = stdout.indexOf(LOGIN_SHELL_PATH_MARKER, contentStart);
    if (end === -1) return undefined;
    const extracted = stdout.slice(contentStart, end).trim();
    return extracted.length > 0 ? extracted : undefined;
  } catch {
    return undefined;
  }
}

export interface DesktopWritableDirs {
  workspaceDir: string;
  playwrightOutputDir: string;
  datasourceCacheDir: string;
  wasmRuntimeDir: string;
  logsDir: string;
}

/**
 * Create all writable runtime directories required by Nango Desktop before
 * `server.js` boots.
 */
export function ensureDesktopWritableDirs(input: {
  userDataDir: string;
  workspaceDir: string;
}): DesktopWritableDirs {
  const playwrightOutputDir = path.join(input.workspaceDir, "playwright");
  const datasourceCacheDir = path.join(input.userDataDir, "cache", "datasource");
  const wasmRuntimeDir = path.join(input.userDataDir, "runtime", "pyodide");
  const logsDir = path.join(input.userDataDir, "logs");

  fs.mkdirSync(input.workspaceDir, { recursive: true });
  fs.mkdirSync(playwrightOutputDir, { recursive: true });
  fs.mkdirSync(datasourceCacheDir, { recursive: true });
  fs.mkdirSync(wasmRuntimeDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  return {
    workspaceDir: input.workspaceDir,
    playwrightOutputDir,
    datasourceCacheDir,
    wasmRuntimeDir,
    logsDir,
  };
}

export interface DesktopServerEnvInput {
  appPort: number;
  pgPort: number;
  betterAuthUrl: string;
  secrets: DesktopSecrets;
  userDataDir: string;
  workspaceDir: string;
  duckdbExtensionDir?: string;
  pgUser?: string;
  pgDatabase?: string;
  baseEnv?: Record<string, string | undefined>;
  /** Optional PATH probed from the user's POSIX login shell on macOS/Linux. */
  loginShellPath?: string;
  /** Platform override for deterministic unit testing. */
  platform?: NodeJS.Platform;
  /** Filesystem existence check override for unit testing. */
  pathExists?: (targetPath: string) => boolean;
}

/**
 * Build the complete environment map injected into `docker/migrate.mjs` and
 * `.next/standalone/server.js`.
 */
export function buildDesktopServerEnv(
  input: DesktopServerEnvInput,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
  };
  const sourceEnv = input.baseEnv ?? process.env;
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (k !== "NODE_ENV" && typeof v === "string") {
      env[k] = v;
    }
  }

  const platform = input.platform ?? process.platform;
  const pathKey =
    Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const mergedPath = resolveDesktopHostPath({
    existingPath: env[pathKey],
    loginShellPath: input.loginShellPath,
    platform,
    env,
    exists: input.pathExists,
  });
  if (mergedPath) {
    env[pathKey] = mergedPath;
  }

  const pgUser = input.pgUser ?? "nango";
  const pgDatabase = input.pgDatabase ?? "nango";

  env.NANGO_DESKTOP = "1";
  env.NO_HTTPS = "1";
  env.COPILOTKIT_TELEMETRY_DISABLED = "true";
  env.NEXT_TELEMETRY_DISABLED = "1";
  env.HOSTNAME = "127.0.0.1";
  env.PORT = String(input.appPort);

  // Ensure loopback traffic (healthchecks, local DB/auth) bypasses any inherited host HTTP proxy.
  const existingNoProxy = env.NO_PROXY ?? env.no_proxy ?? "";
  const noProxyEntries = existingNoProxy
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const host of ["127.0.0.1", "localhost"]) {
    if (!noProxyEntries.includes(host)) {
      noProxyEntries.push(host);
    }
  }
  const mergedNoProxy = noProxyEntries.join(",");
  env.NO_PROXY = mergedNoProxy;
  env.no_proxy = mergedNoProxy;
  env.BETTER_AUTH_URL = input.betterAuthUrl;
  env.BETTER_AUTH_SECRET = input.secrets.betterAuthSecret;
  env.CREDENTIAL_ENCRYPTION_KEYRING = input.secrets.credentialEncryptionKeyring;
  env.CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID = "k1";

  env.POSTGRES_HOST = "127.0.0.1";
  env.POSTGRES_PORT = String(input.pgPort);
  env.POSTGRES_USER = pgUser;
  env.POSTGRES_PASSWORD = input.secrets.postgresPassword;
  env.POSTGRES_DB = pgDatabase;

  env.NANGO_USER_DATA_DIR = input.userDataDir;
  env.NANGO_DEFAULT_HOST_FILE_ROOT = input.workspaceDir;

  if (input.duckdbExtensionDir) {
    env.NANGO_DUCKDB_EXTENSION_DIR = input.duckdbExtensionDir;
  }

  return env;
}

/**
 * Compute exponential backoff delay in milliseconds (`1000`, `2000`, `4000`, ...).
 */
export function computeBackoffDelayMs(
  attempt: number,
  baseDelayMs: number = 1_000,
): number {
  const clamped = Math.max(1, Math.floor(attempt));
  return baseDelayMs * Math.pow(2, clamped - 1);
}

export interface ServerManagerOptions extends DesktopServerEnvInput {
  /** Bundled Node 24 executable used to run `migrate.mjs` and `server.js`. */
  bundledNodeExe: string;
  /** Root directory of the repaired Next.js standalone bundle (contains `server.js` and `docker/migrate.mjs`). */
  standaloneDir: string;
  /** Desktop application version used to skip redundant migration subprocesses when unchanged. */
  appVersion?: string;
  /** Force running migrations even if `.migrated-version` matches (e.g. freshly initialized PG cluster). */
  forceMigrate?: boolean;
  /** Readiness timeout in milliseconds (default 60_000ms). */
  readyTimeoutMs?: number;
  /** Optional callback invoked when consecutive crash restarts are exhausted. */
  onFatalExit?: (err: Error) => void;
  /** Optional callback invoked after an unexpected exit recovers and becomes ready again. */
  onRestarted?: () => void;
}

export class ServerManager {
  private readonly opts: ServerManagerOptions;
  private readonly readyTimeoutMs: number;
  private proc: ChildProcess | null = null;
  private logStream: fs.WriteStream | null = null;
  private stopping = false;
  private consecutiveCrashes = 0;

  constructor(opts: ServerManagerOptions) {
    this.opts = opts;
    this.readyTimeoutMs =
      opts.readyTimeoutMs ?? DEFAULT_SERVER_READY_TIMEOUT_MS;
  }

  private migrationMarkerPath(): string {
    return path.join(this.opts.userDataDir, "runtime", ".migrated-version");
  }

  private shouldSkipMigrations(): boolean {
    if (this.opts.forceMigrate || !this.opts.appVersion) return false;
    try {
      const recorded = fs.readFileSync(this.migrationMarkerPath(), "utf8").trim();
      return recorded === this.opts.appVersion;
    } catch {
      return false;
    }
  }

  private recordMigratedVersion(): void {
    if (!this.opts.appVersion) return;
    try {
      const markerPath = this.migrationMarkerPath();
      fs.mkdirSync(path.dirname(markerPath), { recursive: true });
      fs.writeFileSync(markerPath, this.opts.appVersion, "utf8");
    } catch {
      // Best-effort marker write; next boot will simply re-run migrate.mjs.
    }
  }

  /**
   * Execute `docker/migrate.mjs` using the bundled Node 24 binary before
   * starting `server.js`.
   */
  async runMigrations(env: NodeJS.ProcessEnv): Promise<void> {
    if (this.shouldSkipMigrations()) {
      return;
    }
    const migrateScript = path.join(
      this.opts.standaloneDir,
      "docker",
      "migrate.mjs",
    );
    await execFileAsync(this.opts.bundledNodeExe, [migrateScript], {
      cwd: this.opts.standaloneDir,
      env,
      timeout: 60_000,
      windowsHide: true,
    });
    this.recordMigratedVersion();
  }

  /**
   * Ensure directories exist, run DB migrations, spawn `server.js`, and wait
   * until the HTTP server responds on `http://127.0.0.1:<appPort>`.
   */
  async start(): Promise<void> {
    this.stopping = false;
    ensureDesktopWritableDirs({
      userDataDir: this.opts.userDataDir,
      workspaceDir: this.opts.workspaceDir,
    });

    const loginShellPath =
      this.opts.loginShellPath ?? (await probePosixLoginShellPath());
    const env = buildDesktopServerEnv({
      ...this.opts,
      loginShellPath,
    });
    await this.runMigrations(env);
    if (this.stopping) return;
    await this.spawnAndWaitReady(env);
  }

  private closeLogStream(): void {
    if (!this.logStream) return;
    try {
      this.logStream.destroy();
    } catch {
      // Ignore stream teardown errors
    }
    this.logStream = null;
  }

  private openServerLogStream(): fs.WriteStream {
    this.closeLogStream();
    const serverLogPath = path.join(this.opts.userDataDir, "logs", "server.log");
    try {
      const st = fs.statSync(serverLogPath);
      if (st.size >= SERVER_LOG_MAX_BYTES) {
        fs.renameSync(serverLogPath, `${serverLogPath}.old`);
      }
    } catch {
      // Missing log or rotation failure is non-fatal
    }
    const stream = fs.createWriteStream(serverLogPath, { flags: "a" });
    this.logStream = stream;
    return stream;
  }

  private async spawnAndWaitReady(env: NodeJS.ProcessEnv): Promise<void> {
    if (this.stopping) return;
    const serverScript = path.join(this.opts.standaloneDir, "server.js");
    const child = spawn(this.opts.bundledNodeExe, [serverScript], {
      cwd: this.opts.standaloneDir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = child;
    let ready = false;

    // Stream Next.js server logs into userData/logs/server.log (rotated at 5 MB).
    const logStream = this.openServerLogStream();
    child.stdout?.pipe(logStream);
    child.stderr?.pipe(logStream);

    child.on("exit", (code, signal) => {
      this.proc = null;
      this.closeLogStream();
      if (!ready || this.stopping) return;
      void this.handleUnexpectedExit(code, signal, env);
    });

    try {
      await this.waitForHttpReady(this.readyTimeoutMs, child);
      if (this.stopping) {
        await this.terminateChildProcess(child);
        if (this.proc === child) {
          this.proc = null;
        }
        return;
      }
      ready = true;
      this.consecutiveCrashes = 0;
    } catch (err) {
      // CONTRACT: Terminate the spawned server.js process if readiness
      // probing times out or fails so no orphan Node server remains bound.
      await this.terminateChildProcess(child);
      if (this.proc === child) {
        this.proc = null;
      }
      throw err;
    }
  }

  private async terminateChildProcess(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited
        }
        resolve();
      }, 5_000);

      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });

      try {
        // On Windows, `child.kill("SIGTERM")` invokes `TerminateProcess` and
        // skips `instrumentation.ts` shutdown hooks; signal via piped stdin first.
        if (
          process.platform === "win32" &&
          child.stdin &&
          !child.stdin.destroyed &&
          child.stdin.writable
        ) {
          child.stdin.write("__NANGO_SHUTDOWN__\n");
          child.stdin.end();
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  private async waitForHttpReady(
    timeoutMs: number,
    child?: ChildProcess,
  ): Promise<void> {
    const probeUrl = `http://127.0.0.1:${this.opts.appPort}/api/health`;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (child && child.exitCode !== null) {
        throw new Error(
          `Next.js standalone server exited prematurely during startup with code ${child.exitCode}.`,
        );
      }
      try {
        const res = await fetch(probeUrl, {
          signal: AbortSignal.timeout(2_000),
        });
        if (res.status > 0) {
          return;
        }
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }

    throw new Error(
      `Next.js standalone server did not become ready at ${probeUrl} within ${timeoutMs}ms.`,
    );
  }

  private async handleUnexpectedExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    env: NodeJS.ProcessEnv,
  ): Promise<void> {
    this.consecutiveCrashes += 1;
    if (this.consecutiveCrashes > MAX_SERVER_CRASH_RESTARTS) {
      const fatal = new Error(
        `Next.js server exited unexpectedly (${this.consecutiveCrashes} consecutive crashes; last code=${String(code)}, signal=${String(signal)}).`,
      );
      this.opts.onFatalExit?.(fatal);
      return;
    }

    const delayMs = computeBackoffDelayMs(this.consecutiveCrashes);
    await new Promise((r) => setTimeout(r, delayMs));
    if (this.stopping) return;

    try {
      await this.spawnAndWaitReady(env);
      if (!this.stopping) {
        this.opts.onRestarted?.();
      }
    } catch (err) {
      this.opts.onFatalExit?.(
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  }

  /**
   * Gracefully stop `server.js` (allowing `instrumentation.ts` shutdown hooks
   * to close `mcpProviderPool` and scheduler timers), force-killing after 5s.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.proc;
    if (!child || child.exitCode !== null) {
      this.proc = null;
      this.closeLogStream();
      return;
    }

    await this.terminateChildProcess(child);
    this.proc = null;
    this.closeLogStream();
  }
}
