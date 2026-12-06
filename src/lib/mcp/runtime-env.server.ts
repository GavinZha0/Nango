/**
 * Fast, spawn-free local runtime probe for the Desktop MCP Market indicator bar.
 *
 * Inspects PATH (plus bundled Desktop Node and `detectLocalBrowsers`) so users
 * immediately see whether `npx`, `uvx`, `python`, `git`, and Chrome/Edge are
 * available before installing `stdio` MCP servers from the Market.
 */

import "server-only";

import { accessSync, constants, existsSync, statSync } from "node:fs";
import path from "node:path";

import { detectLocalBrowsers } from "@/lib/playwright/browser-detect.server";

export type HostRuntimeId = "node" | "uvx" | "python" | "git" | "browser";

export interface HostRuntimeItem {
  id: HostRuntimeId;
  label: string;
  available: boolean;
  detail: string;
  installHint?: string;
  installCommand?: string;
}

export interface HostRuntimeEnvReport {
  isDesktop: boolean;
  platform: NodeJS.Platform;
  runtimes: HostRuntimeItem[];
}

export interface DetectHostRuntimeEnvOptions {
  isDesktop?: boolean;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  execPath?: string;
  isExecutable?: (targetPath: string) => boolean;
  detectBrowsers?: typeof detectLocalBrowsers;
}

const CACHE_TTL_MS = 60_000;
let cachedReport: { value: HostRuntimeEnvReport; expiresAt: number } | null = null;

function defaultIsExecutable(
  targetPath: string,
  platform: NodeJS.Platform,
): boolean {
  try {
    if (!existsSync(/*turbopackIgnore: true*/ targetPath)) return false;
    const st = statSync(/*turbopackIgnore: true*/ targetPath);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      accessSync(/*turbopackIgnore: true*/ targetPath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Scan PATH directories for the first matching executable without spawning a shell.
 */
export function findExecutableOnPath(
  names: readonly string[],
  opts: {
    platform?: NodeJS.Platform;
    env?: Record<string, string | undefined>;
    isExecutable?: (targetPath: string) => boolean;
  } = {},
): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const checkExec =
    opts.isExecutable ?? ((p: string) => defaultIsExecutable(p, platform));
  const isWin = platform === "win32";
  const pathKey =
    Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const rawPath = env[pathKey] ?? "";
  const sep = isWin ? ";" : ":";
  const pathDirs = rawPath
    .split(sep)
    .map((d) => d.trim())
    .filter(Boolean);

  const pathExts = isWin
    ? (env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
    : [""];

  const joinPath = isWin ? path.win32.join : path.posix.join;

  for (const dir of pathDirs) {
    for (const name of names) {
      if (isWin) {
        const lower = name.toLowerCase();
        const hasExt = pathExts.some((ext) => lower.endsWith(ext));
        const candidates = hasExt
          ? [joinPath(dir, name)]
          : pathExts.map((ext) => joinPath(dir, `${name}${ext}`));
        for (const candidate of candidates) {
          if (checkExec(candidate)) return candidate;
        }
      } else {
        const candidate = joinPath(dir, name);
        if (checkExec(candidate)) return candidate;
      }
    }
  }
  return null;
}

/**
 * Probe host runtimes relevant to MCP Market `stdio` servers.
 */
export function detectHostRuntimeEnv(
  opts: DetectHostRuntimeEnvOptions = {},
): HostRuntimeEnvReport {
  const isDesktop = opts.isDesktop ?? process.env.NANGO_DESKTOP === "1";
  const platform = opts.platform ?? process.platform;

  if (!isDesktop) {
    return { isDesktop: false, platform, runtimes: [] };
  }

  const env = opts.env ?? process.env;
  const isWin = platform === "win32";
  const checkExec = opts.isExecutable;

  const nodePath =
    opts.execPath || process.execPath || findExecutableOnPath(["node"], { platform, env, isExecutable: checkExec });
  const uvxPath = findExecutableOnPath(["uvx", "uv"], {
    platform,
    env,
    isExecutable: checkExec,
  });
  const pythonPath = findExecutableOnPath(
    isWin ? ["python", "python3", "py"] : ["python3", "python"],
    { platform, env, isExecutable: checkExec },
  );
  const gitPath = findExecutableOnPath(["git"], {
    platform,
    env,
    isExecutable: checkExec,
  });

  const browserEnv = (opts.detectBrowsers ?? detectLocalBrowsers)({
    platform,
    env,
  });
  const browserAvailable = browserEnv.detected.length > 0;
  const browserNames = browserEnv.detected
    .map((id) => (id === "chrome" ? "Chrome" : "Edge"))
    .join(" / ");

  const uvInstallCmd = isWin
    ? 'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"'
    : "curl -LsSf https://astral.sh/uv/install.sh | sh";
  const gitInstallCmd = isWin
    ? "winget install --id Git.Git -e"
    : platform === "darwin"
      ? "xcode-select --install"
      : undefined;

  const runtimes: HostRuntimeItem[] = [
    {
      id: "node",
      label: "Node",
      available: Boolean(nodePath),
      detail: nodePath ? `Bundled (${nodePath})` : "Not found",
    },
    {
      id: "uvx",
      label: "uvx",
      available: Boolean(uvxPath),
      detail: uvxPath ?? "Not found (required by Python/uvx MCP servers)",
      ...(uvxPath
        ? {}
        : {
            installHint: "Install uv to enable uvx-based MCP servers",
            installCommand: uvInstallCmd,
          }),
    },
    {
      id: "python",
      label: "Python",
      available: Boolean(pythonPath),
      detail: pythonPath ?? "Not found",
      ...(pythonPath
        ? {}
        : {
            installHint: "Install Python 3 (or uv) for Python-based tools",
          }),
    },
    {
      id: "git",
      label: "Git",
      available: Boolean(gitPath),
      detail: gitPath ?? "Not found (required by Git / GitHub-backed uvx MCPs)",
      ...(gitPath
        ? {}
        : {
            installHint: "Install Git on this machine",
            ...(gitInstallCmd ? { installCommand: gitInstallCmd } : {}),
          }),
    },
    {
      id: "browser",
      label: browserAvailable ? browserNames : "Browser",
      available: browserAvailable,
      detail: browserAvailable
        ? `Detected: ${browserNames}`
        : "Neither Chrome nor Edge found in standard paths",
      ...(browserAvailable
        ? {}
        : {
            installHint: "Install Google Chrome or Microsoft Edge for Playwright / Chrome DevTools MCP",
          }),
    },
  ];

  return { isDesktop: true, platform, runtimes };
}

/**
 * Cached wrapper for `/api/mcp-servers/runtime-env` with optional forced refresh.
 */
export function getCachedHostRuntimeEnv(forceRefresh = false): HostRuntimeEnvReport {
  const now = Date.now();
  if (!forceRefresh && cachedReport && cachedReport.expiresAt > now) {
    return cachedReport.value;
  }
  const value = detectHostRuntimeEnv();
  cachedReport = { value, expiresAt: now + CACHE_TTL_MS };
  return value;
}

export function clearHostRuntimeEnvCache(): void {
  cachedReport = null;
}
