/**
 * Pyodide runtime metadata, CDN URL builder, package alias normalization, and
 * lightweight Python top-level import extraction.
 *
 * The active Pyodide version is configured via `sandbox.wasm.pyodide_version`
 * (default `"314.0.8"`). Core files are downloaded over HTTPS without hardcoded
 * checksums so upgrading versions only requires changing the config value;
 * scientific wheels still verify against each release's own `pyodide-lock.json`.
 *
 * See docs/sandbox.md.
 */

export const DEFAULT_PYODIDE_VERSION = "314.0.8";

const PYODIDE_VERSION_REGEX = /^[0-9]+(?:\.[0-9]+){2}(?:[-.][A-Za-z0-9]+)*$/;

export function isValidPyodideVersion(version: string): boolean {
  return PYODIDE_VERSION_REGEX.test(version.trim());
}

export function getPyodideCdnBase(version: string): string {
  return `https://cdn.jsdelivr.net/pyodide/v${version.trim()}/full/`;
}

/** Core runtime files shared by all Pyodide releases. */
export const PYODIDE_COMMON_CORE_FILES = [
  "pyodide.mjs",
  "pyodide.asm.wasm",
  "python_stdlib.zip",
  "pyodide-lock.json",
] as const;

/** Pyodide 314+ ships `pyodide.asm.mjs`; older releases (0.27.x) shipped `pyodide.asm.js`. */
export const PYODIDE_ASM_JS_CANDIDATES = [
  "pyodide.asm.mjs",
  "pyodide.asm.js",
] as const;

/** Common short aliases normalized to Pyodide package names. */
export const PACKAGE_ALIASES: Record<string, string> = {
  sklearn: "scikit-learn",
  pil: "pillow",
  yaml: "pyyaml",
  bs4: "beautifulsoup4",
  dateutil: "python-dateutil",
};

/** Normalize a configured package name (handles e.g. `sklearn` -> `scikit-learn`). */
export function normalizePackageName(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return PACKAGE_ALIASES[lower] ?? lower;
}

/**
 * Extract top-level imported module names from a Python script so the host can
 * pre-download any needed Pyodide wheels before starting the isolated worker.
 */
export function extractPythonImports(code: string): string[] {
  const found = new Set<string>();
  const lines = code.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    const fromMatch = line.match(
      /^from\s+([A-Za-z_][A-Za-z0-9_]*)(?:\.[A-Za-z0-9_]+)*\s+import\b/,
    );
    if (fromMatch?.[1]) {
      found.add(fromMatch[1]);
      continue;
    }

    const importMatch = line.match(/^import\s+(.+)$/);
    if (importMatch?.[1]) {
      for (const part of importMatch[1].split(",")) {
        const mod = part.trim().split(/\s+as\s+/)[0]?.trim().split(".")[0];
        if (mod && /^[A-Za-z_][A-Za-z0-9_]*$/.test(mod)) {
          found.add(mod);
        }
      }
    }
  }

  return [...found];
}
