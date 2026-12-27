// On-demand Pyodide core & SHA-256 verified scientific wheel cache manager.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { NangoError } from "@nango/shared";
import { extractPythonImports } from "../static-scan.js";
import type { SandboxStatus } from "../types.js";

export const DEFAULT_PYODIDE_VERSION = "314.0.8";
const VALID_PYODIDE_VERSION = /^[0-9]+(?:\.[0-9]+){2}(?:[-.][A-Za-z0-9]+)*$/;

const COMMON_CORE_FILES = [
  "pyodide.mjs",
  "pyodide.asm.wasm",
  "python_stdlib.zip",
  "pyodide-lock.json",
] as const;

const ASM_JS_CANDIDATES = ["pyodide.asm.mjs", "pyodide.asm.js"] as const;

const ALLOWED_PACKAGES = new Set([
  "numpy",
  "pandas",
  "pyarrow",
  "pytz",
  "polars",
  "matplotlib",
  "scikit-learn",
  "sklearn",
  "duckdb",
  "scipy",
  "statsmodels",
  "pillow",
  "pil",
  "networkx",
  "python-dateutil",
  "dateutil",
]);

interface LockPackage {
  name: string;
  file_name: string;
  sha256?: string;
  imports?: string[];
  depends?: string[];
}

interface PyodideLock {
  packages: Record<string, LockPackage>;
}

function getCdnBase(version: string): string {
  return `https://cdn.jsdelivr.net/pyodide/v${version.trim()}/full/`;
}

async function downloadAtomic(
  url: string,
  destPath: string,
  expectedSha256?: string,
): Promise<void> {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) {
    throw new NangoError("UPSTREAM_ERROR", `Failed to download ${url}: HTTP ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (expectedSha256) {
    const actual = createHash("sha256").update(buf).digest("hex");
    if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new NangoError(
        "POLICY_DENIED",
        `SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`,
      );
    }
  }
  const tmp = `${destPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, buf);
  renameSync(tmp, destPath);
}

export class PyodideRuntimeManager {
  private readonly dataDir: string;
  private readonly getVersionFn: () => string;
  private lockCache: { version: string; data: PyodideLock } | null = null;

  constructor(dataDir: string, versionOrGetter: string | (() => string) = DEFAULT_PYODIDE_VERSION) {
    this.dataDir = dataDir;
    this.getVersionFn =
      typeof versionOrGetter === "function" ? versionOrGetter : () => versionOrGetter;
  }

  get version(): string {
    const raw = this.getVersionFn().trim();
    return VALID_PYODIDE_VERSION.test(raw) ? raw : DEFAULT_PYODIDE_VERSION;
  }

  get runtimeDir(): string {
    return join(this.dataDir, "runtime", "pyodide", this.version);
  }

  isCoreReady(): boolean {
    if (!existsSync(this.runtimeDir)) return false;
    for (const file of COMMON_CORE_FILES) {
      if (!existsSync(join(this.runtimeDir, file))) return false;
    }
    return ASM_JS_CANDIDATES.some((f) => existsSync(join(this.runtimeDir, f)));
  }

  getStatus(): SandboxStatus {
    const ready = this.isCoreReady();
    const cachedPackages: string[] = [];
    if (existsSync(this.runtimeDir)) {
      for (const name of readdirSync(this.runtimeDir)) {
        if (name.endsWith(".whl") || (name.endsWith(".zip") && name !== "python_stdlib.zip")) {
          cachedPackages.push(name);
        }
      }
    }
    return {
      mode: "wasm",
      ready,
      pyodideVersion: this.version,
      runtimeDir: this.runtimeDir,
      cachedPackages: cachedPackages.sort(),
    };
  }

  async ensureCoreReady(): Promise<void> {
    if (this.isCoreReady()) return;
    mkdirSync(this.runtimeDir, { recursive: true });
    const base = getCdnBase(this.version);

    for (const file of COMMON_CORE_FILES) {
      const dest = join(this.runtimeDir, file);
      if (!existsSync(dest)) {
        await downloadAtomic(`${base}${file}`, dest);
      }
    }

    const hasAsm = ASM_JS_CANDIDATES.some((f) => existsSync(join(this.runtimeDir, f)));
    if (!hasAsm) {
      let downloaded = false;
      for (const candidate of ASM_JS_CANDIDATES) {
        try {
          await downloadAtomic(`${base}${candidate}`, join(this.runtimeDir, candidate));
          downloaded = true;
          break;
        } catch {
          // Try older/newer candidate filename
        }
      }
      if (!downloaded) {
        throw new NangoError(
          "UPSTREAM_ERROR",
          `Could not download Pyodide asm JS for version ${this.version}.`,
        );
      }
    }
  }

  private loadLock(): PyodideLock {
    const ver = this.version;
    if (!this.lockCache || this.lockCache.version !== ver) {
      const raw = readFileSync(join(this.runtimeDir, "pyodide-lock.json"), "utf8");
      this.lockCache = { version: ver, data: JSON.parse(raw) as PyodideLock };
    }
    return this.lockCache.data;
  }

  async ensurePackagesForCode(code: string): Promise<string[]> {
    await this.ensureCoreReady();
    const lock = this.loadLock();
    const imports = extractPythonImports(code);

    // Map top-level import names to Pyodide lock package names.
    const importToPkg = new Map<string, string>();
    for (const [pkgKey, pkg] of Object.entries(lock.packages)) {
      importToPkg.set(pkgKey.toLowerCase(), pkgKey);
      importToPkg.set(pkg.name.toLowerCase(), pkgKey);
      for (const imp of pkg.imports ?? []) {
        importToPkg.set(imp.toLowerCase(), pkgKey);
      }
    }

    const requested = new Set<string>();
    for (const imp of imports) {
      const lower = imp.split(".")[0]!.toLowerCase();
      if (!ALLOWED_PACKAGES.has(lower)) continue;
      const key = importToPkg.get(lower);
      if (key) requested.add(key);
    }

    if (requested.size === 0) return [];

    // Resolve full transitive closure from pyodide-lock.json and download with SHA-256 verification.
    const toDownload = new Set<string>();
    const queue = [...requested];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (toDownload.has(cur)) continue;
      const pkg = lock.packages[cur];
      if (!pkg) continue;
      toDownload.add(cur);
      for (const dep of pkg.depends ?? []) {
        if (!toDownload.has(dep)) queue.push(dep);
      }
    }

    const base = getCdnBase(this.version);
    for (const pkgKey of toDownload) {
      const pkg = lock.packages[pkgKey];
      if (!pkg?.file_name) continue;
      const dest = join(this.runtimeDir, pkg.file_name);
      if (!existsSync(dest)) {
        await downloadAtomic(`${base}${pkg.file_name}`, dest, pkg.sha256);
      }
    }

    return [...requested];
  }
}
