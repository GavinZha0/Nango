// Unified host-path jail shared by SecurityGateway, local-fs, and Gateway workingDir validation (I-2).
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { AuthorizedPath } from "@nango/shared";

export type PathOps = typeof posix;

const HOST_PATH_OPS: PathOps = process.platform === "win32" ? win32 : posix;
const HOST_CASE_INSENSITIVE = process.platform === "win32";

export interface PathSemantics {
  pathOps?: PathOps;
  caseInsensitive?: boolean;
  homeDir?: string;
  realpath?: (p: string) => string;
  exists?: (p: string) => boolean;
}

export function buildDefaultBlockedPaths(
  pathOps: PathOps = HOST_PATH_OPS,
  home: string = homedir(),
): string[] {
  return [
    pathOps.join(home, "Nango", "data"),
    pathOps.join(home, ".nango"),
    pathOps.join(home, ".ssh"),
    pathOps.join(home, ".aws"),
    pathOps.join(home, ".gnupg"),
    pathOps.join(home, ".kube"),
    pathOps.join(home, ".docker"),
    pathOps.join(home, ".config", "gh"),
    pathOps.join(home, ".config", "gcloud"),
    pathOps.join(home, ".netrc"),
    pathOps.join(home, ".git-credentials"),
    pathOps.join(home, "Library", "Keychains"),
  ].map((p) => pathOps.resolve(p));
}

export const DEFAULT_BLOCKED_PATHS: readonly string[] = buildDefaultBlockedPaths();

export const SENSITIVE_COMMAND_TOKENS: readonly string[] = [
  ".nango",
  ".master.key",
  "credentials.enc",
  "/.ssh",
  "\\.ssh",
  "~/.ssh",
  "/.aws",
  "\\.aws",
  "~/.aws",
  "/.gnupg",
  "\\.gnupg",
  "~/.gnupg",
  "/.kube",
  "\\.kube",
  "~/.kube",
  "/.docker",
  "\\.docker",
  "~/.docker",
  ".netrc",
  ".git-credentials",
];

export function expandHome(
  p: string,
  pathOps: PathOps = HOST_PATH_OPS,
  home: string = homedir(),
): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return pathOps.join(home, p.slice(2));
  }
  return p;
}

// Resolve symlinks on the nearest existing ancestor so new-file writes cannot escape via symlinked parent dirs.
export function resolveRealPath(p: string, semantics?: PathSemantics): string {
  const pathOps = semantics?.pathOps ?? HOST_PATH_OPS;
  const home = semantics?.homeDir ?? homedir();
  const exists = semantics?.exists ?? existsSync;
  const realpath = semantics?.realpath ?? realpathSync;
  const abs = pathOps.resolve(expandHome(p, pathOps, home));
  if (exists(abs)) return realpath(abs);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    const parent = pathOps.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ""));
    cur = parent;
    if (exists(cur)) {
      return pathOps.join(realpath(cur), ...tail);
    }
  }
}

export function normalizePathForCompare(resolved: string, caseInsensitive: boolean): string {
  const trimmed =
    resolved.length > 1 && !/^[A-Za-z]:[\\/]$/.test(resolved)
      ? resolved.replace(/[/\\]+$/, "")
      : resolved;
  return caseInsensitive ? trimmed.toLowerCase() : trimmed;
}

export function isFilesystemRoot(resolved: string, semantics?: PathSemantics): boolean {
  const pathOps = semantics?.pathOps ?? HOST_PATH_OPS;
  const norm = pathOps.resolve(resolved);
  return pathOps.dirname(norm) === norm;
}

export function isWithinRoot(root: string, target: string, semantics?: PathSemantics): boolean {
  const pathOps = semantics?.pathOps ?? HOST_PATH_OPS;
  const caseInsensitive =
    semantics?.caseInsensitive ??
    (semantics?.pathOps ? semantics.pathOps === win32 : HOST_CASE_INSENSITIVE);
  const home = semantics?.homeDir ?? homedir();
  const r = normalizePathForCompare(resolveRealPath(root, semantics), caseInsensitive);
  const candidate = pathOps.isAbsolute(target)
    ? target
    : pathOps.resolve(expandHome(root, pathOps, home), target);
  const t = normalizePathForCompare(resolveRealPath(candidate, semantics), caseInsensitive);
  if (t === r) return true;
  if (r.endsWith("/") || r.endsWith("\\")) return t.startsWith(r);
  return t.startsWith(`${r}\\`) || t.startsWith(`${r}/`);
}

// SECURITY: Critical roots (filesystem root, home dir, workingDir root, space root) can never be deleted.
export function isCriticalDeleteTarget(
  target: string,
  opts: { workingDir?: string | null; defaultRoot?: string | null },
  semantics?: PathSemantics,
): boolean {
  const caseInsensitive =
    semantics?.caseInsensitive ??
    (semantics?.pathOps ? semantics.pathOps === win32 : HOST_CASE_INSENSITIVE);
  const home = semantics?.homeDir ?? homedir();
  const resolved = resolveRealPath(target, semantics);
  if (isFilesystemRoot(resolved, semantics)) return true;

  const normTarget = normalizePathForCompare(resolved, caseInsensitive);
  const criticalRoots = [home, opts.workingDir, opts.defaultRoot].filter((v): v is string =>
    Boolean(v),
  );
  for (const root of criticalRoots) {
    const normRoot = normalizePathForCompare(resolveRealPath(root, semantics), caseInsensitive);
    if (normTarget === normRoot) return true;
  }
  return false;
}

export interface PathAccessInput {
  target: string;
  baseDir?: string | null;
  isWrite: boolean;
  isDelete?: boolean;
  defaultRoot?: string | null;
  workingDir?: string | null;
  allowedDirs?: readonly string[];
  authorizedPaths?: readonly AuthorizedPath[];
  blockedPaths: readonly string[];
  writeProtectedPaths?: readonly string[];
}

export type PathAccessResult =
  | { allowed: true; resolvedPath: string }
  | { allowed: false; reason: string };

export function evaluatePathAccess(
  input: PathAccessInput,
  semantics?: PathSemantics,
): PathAccessResult {
  const pathOps = semantics?.pathOps ?? HOST_PATH_OPS;
  const caseInsensitive =
    semantics?.caseInsensitive ??
    (semantics?.pathOps ? semantics.pathOps === win32 : HOST_CASE_INSENSITIVE);
  const home = semantics?.homeDir ?? homedir();

  const allowedRoots: Array<{ path: string; writable: boolean }> = [];
  if (input.defaultRoot) allowedRoots.push({ path: input.defaultRoot, writable: true });
  if (input.workingDir) allowedRoots.push({ path: input.workingDir, writable: true });
  for (const dir of input.allowedDirs ?? []) {
    allowedRoots.push({ path: dir, writable: true });
  }
  for (const ap of input.authorizedPaths ?? []) {
    allowedRoots.push({ path: ap.path, writable: ap.access === "rw" });
  }

  const baseDir = input.baseDir ?? input.workingDir ?? input.defaultRoot ?? allowedRoots[0]?.path;
  const expanded = expandHome(input.target, pathOps, home);
  const resolvedTarget = pathOps.isAbsolute(expanded)
    ? pathOps.resolve(expanded)
    : baseDir
      ? pathOps.resolve(baseDir, expanded)
      : pathOps.resolve(expanded);
  const realTarget = resolveRealPath(resolvedTarget, semantics);

  if (input.blockedPaths.some((bp) => isWithinRoot(bp, realTarget, semantics))) {
    return {
      allowed: false,
      reason: `Path '${input.target}' escapes into blocked sensitive directory`,
    };
  }

  if (
    input.isDelete &&
    isCriticalDeleteTarget(
      realTarget,
      { workingDir: input.workingDir, defaultRoot: input.defaultRoot },
      semantics,
    )
  ) {
    return {
      allowed: false,
      reason: `Deleting critical path '${input.target}' is forbidden`,
    };
  }

  if (
    input.isWrite &&
    (input.writeProtectedPaths ?? []).some((wp) => isWithinRoot(wp, realTarget, semantics))
  ) {
    return {
      allowed: false,
      reason: `Path '${input.target}' is inside a write-protected workspace control directory`,
    };
  }

  if (allowedRoots.length > 0) {
    const matchingRoots = allowedRoots
      .filter((r) => isWithinRoot(r.path, realTarget, semantics))
      .map((r) => ({
        ...r,
        normLen: normalizePathForCompare(resolveRealPath(r.path, semantics), caseInsensitive)
          .length,
      }));
    if (matchingRoots.length === 0) {
      return {
        allowed: false,
        reason: `Path '${input.target}' escapes authorized roots`,
      };
    }
    // SECURITY: Most specific root wins, and read-only beats read-write on equal specificity.
    if (input.isWrite) {
      const maxLen = Math.max(...matchingRoots.map((r) => r.normLen));
      const mostSpecific = matchingRoots.filter((r) => r.normLen === maxLen);
      if (!mostSpecific.every((r) => r.writable)) {
        return {
          allowed: false,
          reason: `Path '${input.target}' is inside a read-only authorized directory`,
        };
      }
    }
  }

  return { allowed: true, resolvedPath: realTarget };
}

// Host-side workingDir validation for Gateway session/task endpoints (D4).
export function validateWorkingDir(
  rawPath: string,
  blockedPaths: readonly string[] = DEFAULT_BLOCKED_PATHS,
): { ok: true; resolvedPath: string } | { ok: false; reason: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: false, reason: "workingDir cannot be empty" };
  const expanded = expandHome(trimmed);
  const abs = HOST_PATH_OPS.resolve(expanded);
  if (!existsSync(abs)) {
    return { ok: false, reason: `workingDir does not exist: ${rawPath}` };
  }
  let real: string;
  try {
    real = realpathSync(abs);
    if (!statSync(real).isDirectory()) {
      return { ok: false, reason: `workingDir is not a directory: ${rawPath}` };
    }
  } catch {
    return { ok: false, reason: `workingDir is not accessible: ${rawPath}` };
  }
  if (isFilesystemRoot(real)) {
    return { ok: false, reason: "workingDir cannot be the filesystem root" };
  }
  if (blockedPaths.some((bp) => isWithinRoot(bp, real))) {
    return { ok: false, reason: `workingDir cannot be inside blocked path: ${rawPath}` };
  }
  return { ok: true, resolvedPath: real };
}
