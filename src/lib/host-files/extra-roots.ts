/**
 * Client-safe schema, parser, and validator for `host.file.extra_roots`.
 *
 * `host.file.root` remains the single primary workspace (default for relative
 * paths, Playwright outputs, and local-shell default cwd). `host.file.extra_roots`
 * lists additional authorized directories with per-root read-only (`ro`) or
 * read-write (`rw`) access.
 */

export const HOST_FILE_EXTRA_ROOTS_KEY = "host.file.extra_roots" as const;
export const MAX_EXTRA_ROOTS = 20;
export const MAX_EXTRA_ROOT_LABEL_CHARS = 64;

export type ExtraRootAccess = "ro" | "rw";

export interface HostFileExtraRoot {
  path: string;
  access: ExtraRootAccess;
  label?: string;
}

/** True when `raw` is a POSIX (`/foo`) or Windows (`C:\foo`, `C:/foo`, `\\srv\share`) absolute path. */
export function isAbsoluteHostPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("/")) return true;
  if (/^[a-zA-Z]:[/\\]/.test(trimmed)) return true;
  if (/^\\\\[^\\/]+[/\\][^\\/]+/.test(trimmed)) return true;
  return false;
}

/** True when `raw` names a filesystem root (`/`, `C:\`, `C:/`, `\\server\share`). */
export function isFilesystemRootPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (/^\/+$/.test(trimmed)) return true;
  if (/^[a-zA-Z]:[/\\]*$/.test(trimmed)) return true;
  if (/^\\\\[^\\/]+[/\\][^\\/]+[/\\]*$/.test(trimmed)) return true;
  return false;
}

function normalizeDedupKey(rawPath: string): string {
  const unified = rawPath.trim().replace(/[\\/]+$/, "").replace(/\\/g, "/");
  return /^[a-zA-Z]:/.test(unified) ? unified.toLowerCase() : unified;
}

function cleanPathString(raw: string): string {
  const trimmed = raw.trim();
  if (isFilesystemRootPath(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/, "");
}

function cleanLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/[\r\n\0]+/g, " ");
  if (trimmed.length === 0) return undefined;
  return trimmed.slice(0, MAX_EXTRA_ROOT_LABEL_CHARS);
}

/**
 * Derive a human-friendly default label from a directory path's basename.
 */
export function defaultLabelForPath(dirPath: string): string {
  const cleaned = dirPath.trim().replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return (parts[parts.length - 1] ?? "").slice(0, MAX_EXTRA_ROOT_LABEL_CHARS);
}

/**
 * Lenient runtime parser for `host.file.extra_roots`.
 * Never throws: malformed JSON or invalid entries are skipped.
 */
export function parseExtraRoots(raw: string | null | undefined): HostFileExtraRoot[] {
  if (!raw || raw.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const seen = new Set<string>();
  const out: HostFileExtraRoot[] = [];

  for (const item of parsed) {
    if (out.length >= MAX_EXTRA_ROOTS) break;
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.path !== "string") continue;
    const cleanedPath = cleanPathString(rec.path);
    if (
      cleanedPath.includes("\0") ||
      !isAbsoluteHostPath(cleanedPath) ||
      isFilesystemRootPath(cleanedPath)
    ) {
      continue;
    }

    const key = normalizeDedupKey(cleanedPath);
    if (seen.has(key)) continue;
    seen.add(key);

    const access: ExtraRootAccess = rec.access === "rw" ? "rw" : "ro";
    const label = cleanLabel(rec.label);
    out.push({
      path: cleanedPath,
      access,
      ...(label ? { label } : {}),
    });
  }

  return out;
}

export type ValidateExtraRootsResult =
  | { ok: true; roots: HostFileExtraRoot[]; canonicalJson: string }
  | { ok: false; message: string };

/**
 * Strict validator used by Admin Config writes (`PATCH /api/admin/config/host.file.extra_roots`).
 */
export function validateExtraRootsJson(raw: string): ValidateExtraRootsResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, roots: [], canonicalJson: "[]" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      message: "host.file.extra_roots must be a valid JSON array.",
    };
  }

  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      message: "host.file.extra_roots must be a JSON array of { path, access, label? }.",
    };
  }

  if (parsed.length > MAX_EXTRA_ROOTS) {
    return {
      ok: false,
      message: `At most ${MAX_EXTRA_ROOTS} extra workspace roots are allowed.`,
    };
  }

  const seen = new Set<string>();
  const roots: HostFileExtraRoot[] = [];

  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, message: `Entry #${i + 1} must be an object.` };
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec.path !== "string" || rec.path.trim().length === 0) {
      return { ok: false, message: `Entry #${i + 1} is missing a non-empty path.` };
    }
    if (rec.path.includes("\0")) {
      return { ok: false, message: `Entry #${i + 1} path contains a NUL byte.` };
    }
    const cleanedPath = cleanPathString(rec.path);
    if (!isAbsoluteHostPath(cleanedPath)) {
      return {
        ok: false,
        message: `Entry #${i + 1} ("${cleanedPath}") must be an absolute path.`,
      };
    }
    if (isFilesystemRootPath(cleanedPath)) {
      return {
        ok: false,
        message: `Entry #${i + 1} ("${cleanedPath}") cannot be a filesystem root directory.`,
      };
    }
    if (rec.access !== "ro" && rec.access !== "rw") {
      return {
        ok: false,
        message: `Entry #${i + 1} ("${cleanedPath}") must specify access as "ro" or "rw".`,
      };
    }

    const key = normalizeDedupKey(cleanedPath);
    if (seen.has(key)) {
      return {
        ok: false,
        message: `Duplicate extra workspace path: "${cleanedPath}".`,
      };
    }
    seen.add(key);

    const label = cleanLabel(rec.label);
    roots.push({
      path: cleanedPath,
      access: rec.access,
      ...(label ? { label } : {}),
    });
  }

  return {
    ok: true,
    roots,
    canonicalJson: JSON.stringify(roots),
  };
}
