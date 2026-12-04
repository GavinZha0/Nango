/**
 * Pyodide WASM runtime manager — handles config-driven version resolution,
 * on-demand HTTPS downloads of core runtime files and scientific wheels, and
 * offline readiness checks.
 *
 * All network downloads happen here in the trusted host process so the isolated
 * WASM worker only ever reads local files from disk.
 *
 * See docs/sandbox.md.
 */

import "server-only";

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { getConfig, getConfigBoolean } from "@/lib/config";
import { getDesktopPyodideRuntimeDir } from "@/lib/constants/desktop-paths";
import { BackendUnavailableError } from "../../errors";
import {
  DEFAULT_PYODIDE_VERSION,
  extractPythonImports,
  getPyodideCdnBase,
  isValidPyodideVersion,
  PYODIDE_ASM_JS_CANDIDATES,
  PYODIDE_COMMON_CORE_FILES,
} from "./runtime-manifest";

interface LockPackage {
  name: string;
  version: string;
  file_name: string;
  sha256?: string;
  imports: string[];
  depends: string[];
}

interface PyodideLockFile {
  info: Record<string, string>;
  packages: Record<string, LockPackage>;
}

export interface WasmRuntimeStatus {
  installed: boolean;
  version: string;
  pythonVersion: string | null;
  runtimeDir: string;
  cachedPackages: string[];
  allowedPackages: string[];
}

const DOWNLOAD_TIMEOUT_MS = 120_000;

const coreInstallPromises = new Map<string, Promise<string>>();
const packageDownloadLocks = new Map<string, Promise<void>>();
let cachedLock: { dir: string; data: PyodideLockFile } | null = null;

/** Resolve the configured Pyodide version (defaults to `314.0.8`). */
export function getConfiguredPyodideVersion(): string {
  const raw = getConfig("sandbox.wasm.pyodide_version", DEFAULT_PYODIDE_VERSION).trim();
  return isValidPyodideVersion(raw) ? raw : DEFAULT_PYODIDE_VERSION;
}

/** Resolve the local directory holding the configured Pyodide runtime files & wheels. */
export function resolveWasmRuntimeDir(
  version: string = getConfiguredPyodideVersion(),
): string {
  const fromDesktop = getDesktopPyodideRuntimeDir();
  if (fromDesktop) {
    return path.join(fromDesktop, version);
  }
  return path.join(process.cwd(), ".cache", "pyodide", version);
}

export function isWasmAutoDownloadEnabled(): boolean {
  const defaultVal = process.env.NANGO_DESKTOP === "1";
  return getConfigBoolean("sandbox.wasm.auto_download", defaultVal);
}

export function getAllowedWasmPackages(): string[] {
  const raw = getConfig(
    "sandbox.wasm.packages",
    "numpy,pandas,pyarrow,pytz,polars,matplotlib,scikit-learn,duckdb,scipy,xgboost,statsmodels,pillow,networkx",
  );
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isCoreRuntimeReady(dir: string = resolveWasmRuntimeDir()): boolean {
  const hasCommon = PYODIDE_COMMON_CORE_FILES.every((f) =>
    fs.existsSync(path.join(dir, f)),
  );
  if (!hasCommon) return false;
  return PYODIDE_ASM_JS_CANDIDATES.some((f) => fs.existsSync(path.join(dir, f)));
}

async function downloadFileAtomically(
  url: string,
  destPath: string,
  expectedSha256?: string,
): Promise<boolean> {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (res.status === 404) {
    return false;
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (expectedSha256) {
    const actualSha256 = crypto.createHash("sha256").update(buf).digest("hex");
    if (actualSha256 !== expectedSha256.toLowerCase()) {
      throw new Error(
        `SHA-256 mismatch for ${path.basename(destPath)}: expected ${expectedSha256}, got ${actualSha256}`,
      );
    }
  }

  const tmpPath = `${destPath}.tmp-${crypto.randomUUID()}`;
  try {
    await fsp.writeFile(tmpPath, buf);
    try {
      await fsp.rename(tmpPath, destPath);
    } catch (err) {
      // Windows rename onto an existing file can fail with EPERM/EEXIST.
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EPERM" || code === "EEXIST") {
        await fsp.unlink(destPath).catch(() => {});
        await fsp.rename(tmpPath, destPath);
      } else {
        throw err;
      }
    }
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
  return true;
}

/**
 * Ensure the configured Pyodide core runtime files exist in `runtimeDir`.
 * Concurrent callers for the same directory share one download promise.
 */
export async function ensureCoreRuntime(opts?: {
  allowDownload?: boolean;
  runtimeDir?: string;
  version?: string;
}): Promise<string> {
  const version = opts?.version ?? getConfiguredPyodideVersion();
  const runtimeDir = opts?.runtimeDir ?? resolveWasmRuntimeDir(version);
  if (isCoreRuntimeReady(runtimeDir)) {
    return runtimeDir;
  }

  const allowDownload = opts?.allowDownload ?? isWasmAutoDownloadEnabled();
  if (!allowDownload) {
    throw new BackendUnavailableError(
      "wasm",
      `Pyodide WASM runtime (${version}) is not installed in "${runtimeDir}" and auto-download is disabled. Enable \`sandbox.wasm.auto_download\` or trigger installation in Admin → Config.`,
    );
  }

  let pending = coreInstallPromises.get(runtimeDir);
  if (!pending) {
    const cdnBase = getPyodideCdnBase(version);
    pending = (async () => {
      await fsp.mkdir(runtimeDir, { recursive: true });

      for (const name of PYODIDE_COMMON_CORE_FILES) {
        const dest = path.join(runtimeDir, name);
        if (fs.existsSync(dest)) continue;
        const ok = await downloadFileAtomically(`${cdnBase}${name}`, dest);
        if (!ok) {
          throw new Error(
            `Pyodide ${version} core file not found (404): ${cdnBase}${name}`,
          );
        }
      }

      const hasAsmJs = PYODIDE_ASM_JS_CANDIDATES.some((f) =>
        fs.existsSync(path.join(runtimeDir, f)),
      );
      if (!hasAsmJs) {
        let fetchedAsm = false;
        for (const candidate of PYODIDE_ASM_JS_CANDIDATES) {
          const ok = await downloadFileAtomically(
            `${cdnBase}${candidate}`,
            path.join(runtimeDir, candidate),
          );
          if (ok) {
            fetchedAsm = true;
            break;
          }
        }
        if (!fetchedAsm) {
          throw new Error(
            `Pyodide ${version} runtime JS not found (${PYODIDE_ASM_JS_CANDIDATES.join(" / ")}) at ${cdnBase}`,
          );
        }
      }

      return runtimeDir;
    })().finally(() => {
      coreInstallPromises.delete(runtimeDir);
    });
    coreInstallPromises.set(runtimeDir, pending);
  }

  return pending;
}

async function loadLockFile(runtimeDir: string): Promise<PyodideLockFile> {
  if (cachedLock && cachedLock.dir === runtimeDir) {
    return cachedLock.data;
  }
  const raw = await fsp.readFile(path.join(runtimeDir, "pyodide-lock.json"), "utf-8");
  const data = JSON.parse(raw) as PyodideLockFile;
  cachedLock = { dir: runtimeDir, data };
  return data;
}

function buildImportToPackageMap(lock: PyodideLockFile): Map<string, string> {
  const map = new Map<string, string>();
  for (const [pkgKey, pkg] of Object.entries(lock.packages)) {
    map.set(pkgKey.toLowerCase(), pkgKey);
    map.set(pkg.name.toLowerCase(), pkgKey);
    for (const imp of pkg.imports ?? []) {
      if (!map.has(imp.toLowerCase())) {
        map.set(imp.toLowerCase(), pkgKey);
      }
    }
  }
  return map;
}

function collectTransitivePackages(
  roots: string[],
  lock: PyodideLockFile,
): LockPackage[] {
  const visited = new Set<string>();
  const result: LockPackage[] = [];

  const visit = (pkgKey: string) => {
    const lower = pkgKey.toLowerCase();
    const resolvedKey =
      lock.packages[pkgKey]
        ? pkgKey
        : Object.keys(lock.packages).find((k) => k.toLowerCase() === lower);
    if (!resolvedKey || visited.has(resolvedKey)) return;
    visited.add(resolvedKey);
    const pkg = lock.packages[resolvedKey];
    if (!pkg) return;
    for (const dep of pkg.depends ?? []) {
      visit(dep);
    }
    result.push(pkg);
  };

  for (const root of roots) {
    visit(root);
  }
  return result;
}

async function ensureSinglePackageWheel(
  pkg: LockPackage,
  runtimeDir: string,
  version: string,
): Promise<void> {
  const dest = path.join(runtimeDir, pkg.file_name);
  if (fs.existsSync(dest)) return;

  const cdnBase = getPyodideCdnBase(version);
  const lockKey = `${runtimeDir}:${pkg.file_name}`;
  let pending = packageDownloadLocks.get(lockKey);
  if (!pending) {
    pending = (async () => {
      const ok = await downloadFileAtomically(
        `${cdnBase}${pkg.file_name}`,
        dest,
        pkg.sha256,
      );
      if (!ok) {
        throw new Error(`Pyodide wheel not found (404): ${cdnBase}${pkg.file_name}`);
      }
    })().finally(() => {
      packageDownloadLocks.delete(lockKey);
    });
    packageDownloadLocks.set(lockKey, pending);
  }
  await pending;
}

/**
 * Resolve and on-demand download only the Pyodide packages imported by `code`
 * (filtered by `sandbox.wasm.packages`). Returns the list of top-level package
 * names to pass to `pyodide.loadPackage(...)` in the offline worker.
 */
export async function ensurePackagesForCode(
  code: string,
  runtimeDir: string,
  opts?: { allowDownload?: boolean; version?: string },
): Promise<string[]> {
  const imports = extractPythonImports(code);
  if (imports.length === 0) return [];

  const version = opts?.version ?? getConfiguredPyodideVersion();
  const lock = await loadLockFile(runtimeDir);
  const importMap = buildImportToPackageMap(lock);
  const allowedList = getAllowedWasmPackages();
  const allowAll = allowedList.includes("*");
  const allowedSet = new Set(allowedList);

  const requestedRoots = new Set<string>();
  for (const imp of imports) {
    const pkgKey = importMap.get(imp.toLowerCase());
    if (!pkgKey) continue;
    if (allowAll || allowedSet.has(pkgKey.toLowerCase())) {
      requestedRoots.add(pkgKey);
    }
  }

  if (requestedRoots.size === 0) return [];

  const allPkgs = collectTransitivePackages([...requestedRoots], lock);
  const allowDownload = opts?.allowDownload ?? isWasmAutoDownloadEnabled();

  for (const pkg of allPkgs) {
    const dest = path.join(runtimeDir, pkg.file_name);
    if (fs.existsSync(dest)) continue;
    if (!allowDownload) {
      throw new BackendUnavailableError(
        "wasm",
        `Pyodide package "${pkg.name}" (${pkg.file_name}) is not cached in "${runtimeDir}" and auto-download is disabled.`,
      );
    }
    await ensureSinglePackageWheel(pkg, runtimeDir, version);
  }

  return [...requestedRoots];
}

/** Explicitly pre-install core runtime + optionally a list of packages (Admin API). */
export async function installWasmRuntime(packages?: string[]): Promise<WasmRuntimeStatus> {
  const version = getConfiguredPyodideVersion();
  const runtimeDir = await ensureCoreRuntime({ allowDownload: true, version });
  const targetPackages = (packages ?? [])
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (targetPackages.length > 0) {
    const lock = await loadLockFile(runtimeDir);
    const allPkgs = collectTransitivePackages(targetPackages, lock);
    for (const pkg of allPkgs) {
      await ensureSinglePackageWheel(pkg, runtimeDir, version);
    }
  }
  return getWasmRuntimeStatus(runtimeDir, version);
}

/** Inspect local Pyodide installation status without touching the network. */
export async function getWasmRuntimeStatus(
  runtimeDir?: string,
  version: string = getConfiguredPyodideVersion(),
): Promise<WasmRuntimeStatus> {
  const dir = runtimeDir ?? resolveWasmRuntimeDir(version);
  const installed = isCoreRuntimeReady(dir);
  const cachedPackages: string[] = [];
  let pythonVersion: string | null = null;

  if (installed) {
    try {
      const lock = await loadLockFile(dir);
      pythonVersion = lock.info?.python ?? null;
      for (const pkg of Object.values(lock.packages)) {
        if (fs.existsSync(path.join(dir, pkg.file_name))) {
          cachedPackages.push(pkg.name);
        }
      }
      cachedPackages.sort();
    } catch {
      // Ignore corrupt lock file here; ensureCoreRuntime will surface errors on run.
    }
  }

  return {
    installed,
    version,
    pythonVersion,
    runtimeDir: dir,
    cachedPackages,
    allowedPackages: getAllowedWasmPackages(),
  };
}

/** Test-only helper to clear cached lockfile state. */
export function _resetWasmRuntimeManagerCache(): void {
  cachedLock = null;
}
