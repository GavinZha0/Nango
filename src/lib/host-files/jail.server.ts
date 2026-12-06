/**
 * Server-only path jail for the host-file tools.
 *
 * The configured root (`host.file.root`) is the ONLY reachable region.
 * Every input path is neutralized before any fs access, then re-checked
 * against the filesystem's own view (realpath) before returning it.
 *
 * SECURITY — threat model: the caller is an LLM whose arguments can be
 * steered by prompt injection in the content it reads. Assumptions:
 *  - Input is hostile and untrusted. It may contain `..`, absolute
 *    paths, drive letters, UNC prefixes, null bytes, or name a
 *    symlink that points outside the mount.
 *  - The root itself is operator-configured and trusted.
 *  - Nothing outside the root may be read or written under any input.
 *
 * Mechanism:
 *  1. Reject null bytes and empty/whitespace input (INVALID_PATH).
 *  2. Treat input as strictly root-relative: leading separators and
 *     drive/UNC prefixes are stripped, then `path.resolve(root, rel)`.
 *     Absolute injection therefore lands inside the root instead of
 *     escaping it.
 *  3. Reject a final component that is a symlink (lstat). Symlinks are
 *     never followed: dangling links would let a write create a file
 *     OUTSIDE the root, and live links would let a read exfiltrate.
 *  4. Containment is evaluated against `fs.realpath` of the parent
 *     directory, so an intermediate directory that is a symlink to an
 *     outside tree is caught even when the leaf does not exist yet.
 *  5. On win32 the containment compare is case-insensitive
 *     (short-name/casing aliases must not produce false rejections),
 *     and both sides are compared with a trailing separator so a
 *     sibling like `/mnt/root-evil` does not pass a `/mnt/root` check.
 *
 * Two entry points share steps 1-3 and 5: `resolveInJail` for file
 * read/write (immediate parent must exist), and `resolveCreateInJail`
 * for `create_folder` (containment proven on the deepest existing
 * ancestor, so missing parents are the expected case).
 */

import "server-only";

import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

import { getConfig } from "@/lib/config";
import { getDesktopUserDataDir } from "@/lib/constants/desktop-paths";

import {
  HOST_FILE_EXTRA_ROOTS_KEY,
  isAbsoluteHostPath,
  parseExtraRoots,
  validateExtraRootsJson,
  type HostFileExtraRoot,
  type ValidateExtraRootsResult,
} from "./extra-roots";
import type { HostFileError } from "./schema";

export interface JailPathOk {
  ok: true;
  /** Absolute path, safe to hand to fs calls. */
  absPath: string;
  /**
   * Canonical display path (posix separators) ready to pass back to host-file
   * tools: root-relative for the primary workspace (`host.file.root`), or
   * canonical absolute path for extra workspaces (`host.file.extra_roots`).
   */
  relPath: string;
  /** Path relative to the matched workspace root (`""` when targeting the root itself). */
  rootRelativePath?: string;
  /** True when the resolved path is a configured workspace root directory itself. */
  isRootSelf?: boolean;
}

export interface JailPathErr {
  ok: false;
  error: HostFileError;
  message: string;
}

export type JailPathResult = JailPathOk | JailPathErr;

/** Configured host-file root, or null when the feature is unconfigured. */
export function getHostFileRoot(): string | null {
  const raw = getConfig("host.file.root", "").trim();
  return raw.length > 0 ? raw : null;
}

/** Configured extra host-file roots (`host.file.extra_roots`). */
export function getHostFileExtraRoots(): HostFileExtraRoot[] {
  return parseExtraRoots(getConfig(HOST_FILE_EXTRA_ROOTS_KEY, "[]"));
}

async function resolveComparablePath(target: string): Promise<string> {
  try {
    return await realpath(/*turbopackIgnore: true*/ target);
  } catch {
    return path.resolve(/*turbopackIgnore: true*/ target);
  }
}

async function overlapsDesktopUserData(
  candidatePath: string,
  desktopUserDataDir?: string | null,
): Promise<boolean> {
  const rawUserData =
    desktopUserDataDir !== undefined ? desktopUserDataDir : getDesktopUserDataDir();
  if (!rawUserData) return false;
  const realUserData = await resolveComparablePath(rawUserData);
  const realCandidate = await resolveComparablePath(candidatePath);
  return isWithin(realUserData, realCandidate) || isWithin(realCandidate, realUserData);
}

/**
 * Server-side validation for `host.file.extra_roots` writes.
 * Adds Nango desktop `<userData>` overlap protection on top of schema validation.
 */
export async function validateExtraRootsServer(
  raw: string,
  opts?: { desktopUserDataDir?: string | null },
): Promise<ValidateExtraRootsResult> {
  const parsed = validateExtraRootsJson(raw);
  if (!parsed.ok) return parsed;

  for (const entry of parsed.roots) {
    if (await overlapsDesktopUserData(entry.path, opts?.desktopUserDataDir)) {
      return {
        ok: false,
        message:
          `Extra workspace "${entry.path}" overlaps Nango's internal application data directory ` +
          "(which stores secrets.bin and pgdata). Choose a dedicated folder instead.",
      };
    }
  }

  return parsed;
}

function invalidPath(detail: string): JailPathErr {
  return { ok: false, error: "INVALID_PATH", message: detail };
}

/** Escape when the configured root is itself missing from the fs. */
function rootUnreachable(root: string): JailPathErr {
  if (process.env.NANGO_DESKTOP === "1") {
    return {
      ok: false,
      error: "ROOT_NOT_CONFIGURED",
      message:
        `Cannot reach the host-file root "${root}". The configured local workspace folder ` +
        "does not exist or is inaccessible. Ask the user to create the folder or select a " +
        "valid local directory for `host.file.root` in Admin → Config — do not retry.",
    };
  }
  // CONTRACT: this is the only place the operator's mount layout is
  // explained, so it names both fix sites instead of guessing which one
  // is wrong.
  return {
    ok: false,
    error: "ROOT_NOT_CONFIGURED",
    message:
      `Cannot reach the host-file root "${root}". The folder is not mounted ` +
      "into the container (or host.file.root points somewhere else). Ask the " +
      "user to check the nango_space volume in docker-compose.yaml and the " +
      "`host.file.root` setting in Admin → Config — do not retry.",
  };
}

/**
 * Hostile input → root-relative segment. No fs access yet.
 *
 * Strip anything that could re-root the join: a drive spec or UNC
 * prefix, then leading separators. `resolve` honours an absolute
 * second argument on posix and resets on a drive letter on win32, so
 * the separators must go LAST — otherwise the "/Windows/…" remainder
 * of "C:/Windows/…" would re-root the join again.
 */
function neutralizeInput(
  inputPath: string,
): { ok: true; rel: string; trimmed: string } | JailPathErr {
  if (inputPath.includes("\0")) {
    return invalidPath("Path contains a NUL byte.");
  }
  const trimmed = inputPath.trim();
  if (trimmed.length === 0) {
    return invalidPath("Path is empty.");
  }

  let rel = trimmed;
  if (/^[a-zA-Z]:/.test(rel) || rel.startsWith("\\\\")) {
    rel = rel.replace(/^[a-zA-Z]:/, "");
  }
  rel = rel.replace(/^[/\\]+/, "");
  if (rel.length === 0) {
    // Input was just "/" or a bare drive — address the root itself.
    rel = ".";
  }

  return { ok: true, rel, trimmed };
}

async function anchorInRealRoot(root: string, rel: string): Promise<{ ok: true; realRoot: string; absPath: string } | JailPathErr> {
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return rootUnreachable(root);
  }
  return {
    ok: true,
    realRoot,
    absPath: path.resolve(/*turbopackIgnore: true*/ root, rel),
  };
}

/** Reject a symlinked final component; missing or regular is fine. */
async function refuseSymlink(
  absPath: string,
  action: string,
  trimmed: string,
): Promise<JailPathErr | null> {
  try {
    const st = await lstat(absPath);
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        error: "PATH_ESCAPE",
        message: `Cannot ${action} "${trimmed}": symlinks are not followed inside the host-file root.`,
      };
    }
  } catch (err) {
    if (!isNotFound(err) && !isNotDir(err)) {
      throw err;
    }
  }
  return null;
}

/**
 * Root-relative input → contained absolute path. `action` labels the
 * tool call for the error strings the LLM sees.
 */
export async function resolveInJail(
  root: string,
  inputPath: string,
  action: "read" | "write",
): Promise<JailPathResult> {
  const input = neutralizeInput(inputPath);
  if (!input.ok) return input;
  const { trimmed } = input;
  const anchored = await anchorInRealRoot(root, input.rel);
  if (!anchored.ok) return anchored;
  const { realRoot, absPath } = anchored;

  // 3. Final component must not be a symlink. ENOENT is expected for
  // new-file writes and is not an error here.
  const symlinkErr = await refuseSymlink(absPath, action, trimmed);
  if (symlinkErr) return symlinkErr;

  // 4. Containment is proven on the PARENT directory only: it must
  // exist, and its realpath must stay inside the root. realpath on the
  // parent collapses every intermediate symlink component, so a
  // `root/a` that links to an outside tree is caught even when the
  // leaf does not exist yet (which is the write path). Checking the
  // parent rather than walking up to the filesystem root keeps
  // "directory missing" a distinct, actionable error.


  // The root addressed as itself ("" or "/"): its parent is outside the
  // jail by definition, so the parent-containment check must not apply.
  if (normalizeForCompare(absPath) === normalizeForCompare(realRoot)) {
    return { ok: true, absPath: realRoot, relPath: "", rootRelativePath: "", isRootSelf: true };
  }

  const parentDir = path.dirname(absPath);
  let realParent: string;
  try {
    realParent = await realpath(parentDir);
  } catch (err) {
    if (isNotFound(err) || isNotDir(err)) {
      return {
        ok: false,
        error: "NOT_FOUND",
        message:
          `Cannot ${action} "${trimmed}": its parent directory does not ` +
          "exist." +
          (action === "write"
            ? " Create it first with `create_folder`."
            : " Nothing can be read from a directory that is not there."),
      };
    }
    throw err;
  }

  if (!isWithin(realRoot, realParent)) {
    return {
      ok: false,
      error: "PATH_ESCAPE",
      message:
        `Cannot ${action} "${trimmed}": the resolved location is outside ` +
        "the configured host-file root.",
    };
  }

  const rel = toRelPath(realRoot, absPath);
  return { ok: true, absPath, relPath: rel, rootRelativePath: rel, isRootSelf: false };
}

/**
 * Root-relative input → contained absolute path for a recursive
 * `mkdir`. Same neutralization and symlink rules as `resolveInJail`,
 * but containment is proven on the DEEPEST EXISTING ANCESTOR instead of
 * the immediate parent — `create_folder` exists precisely to build
 * missing parents, so a missing ancestor is the normal case rather than
 * an error.
 *
 * Termination is guaranteed: the walk stops at `root`, whose realpath is
 * resolved before the walk starts.
 */
export async function resolveCreateInJail(
  root: string,
  inputPath: string,
): Promise<JailPathResult> {
  const input = neutralizeInput(inputPath);
  if (!input.ok) return input;
  const { trimmed } = input;

  const anchored = await anchorInRealRoot(root, input.rel);
  if (!anchored.ok) return anchored;
  const { realRoot, absPath } = anchored;

  // Lexical containment first: `..` segments are resolved above, so this
  // only fires for a path that was re-rooted into a sibling of the
  // original argument. Without it, the ancestor walk below could accept
  // a candidate that never lived under the root.
  if (!isWithin(realRoot, path.resolve(/*turbopackIgnore: true*/ absPath))) {
    return {
      ok: false,
      error: "PATH_ESCAPE",
      message:
        `Cannot create "${trimmed}": the resolved location is outside ` +
        "the configured host-file root.",
    };
  }

  const symlinkErr = await refuseSymlink(absPath, "create a directory at", trimmed);
  if (symlinkErr) return symlinkErr;

  if (normalizeForCompare(absPath) === normalizeForCompare(realRoot)) {
    return { ok: true, absPath: realRoot, relPath: "", rootRelativePath: "", isRootSelf: true };
  }

  let anchor = path.dirname(absPath);
  let realAnchor: string | null = null;
  for (;;) {
    try {
      realAnchor = await realpath(anchor);
      break;
    } catch (err) {
      if (!isNotFound(err) && !isNotDir(err)) throw err;
      const parent = path.dirname(anchor);
      if (parent === anchor) {
        // Ran out of filesystem above the candidate without finding an
        // existing directory — the root itself should have stopped us.
        return {
          ok: false,
          error: "PATH_ESCAPE",
          message: `Cannot create "${trimmed}": no existing ancestor of the path.`,
        };
      }
      anchor = parent;
    }
  }

  if (!isWithin(realRoot, realAnchor)) {
    return {
      ok: false,
      error: "PATH_ESCAPE",
      message:
        `Cannot create "${trimmed}": an existing parent directory resolves ` +
        "outside the configured host-file root.",
    };
  }

  const rel = toRelPath(realRoot, absPath);
  return { ok: true, absPath, relPath: rel, rootRelativePath: rel, isRootSelf: false };
}

export interface MultiRootResolveOptions {
  /** Override `host.file.root` (tests). */
  primaryRoot?: string | null;
  /** Override `host.file.extra_roots` (tests). */
  extraRoots?: readonly HostFileExtraRoot[];
  /** Ephemeral single-file read-only grants attached to the current chat session. */
  sessionFiles?: readonly string[];
  /** Override Nango desktop `<userData>` dir (tests). */
  desktopUserDataDir?: string | null;
}

interface CandidateRoot {
  path: string;
  access: "ro" | "rw";
  label?: string;
  isPrimary: boolean;
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}

/**
 * True when `trimmed` unambiguously names a host absolute path rather than a
 * sloppy root-relative path like `"/notes.md"` or `"/inbox/downloads"`.
 */
function isExplicitHostAbsolutePath(trimmed: string): boolean {
  if (/^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith("\\\\")) {
    return true;
  }
  return process.platform !== "win32" && trimmed.startsWith("/") && trimmed.slice(1).includes("/");
}

function unconfiguredRootErr(): JailPathErr {
  if (process.env.NANGO_DESKTOP === "1") {
    return {
      ok: false,
      error: "ROOT_NOT_CONFIGURED",
      message:
        "Host file access is off — neither `host.file.root` nor `host.file.extra_roots` is configured. " +
        "Ask the user to set a local workspace folder in Admin → Config. Do not retry.",
    };
  }
  return {
    ok: false,
    error: "ROOT_NOT_CONFIGURED",
    message:
      "Host file access is off — there is no permission to read or write " +
      "because `host.file.root` is empty. Ask the user to check the " +
      "container's nango_space mount and point `host.file.root` " +
      "(Admin → Config) at that container path. Do not retry.",
  };
}

interface MatchedRoot {
  root: CandidateRoot;
  relInside: string;
}

async function matchAuthorizedRoot(
  trimmed: string,
  candidates: readonly CandidateRoot[],
): Promise<MatchedRoot | null> {
  const lexicalTarget = path.resolve(/*turbopackIgnore: true*/ trimmed);
  let realTarget: string | null = null;
  try {
    const st = await lstat(/*turbopackIgnore: true*/ lexicalTarget);
    if (!st.isSymbolicLink()) {
      realTarget = await realpath(/*turbopackIgnore: true*/ lexicalTarget);
    }
  } catch {
    realTarget = null;
  }

  const matched: Array<{ root: CandidateRoot; relInside: string; rankLen: number }> = [];

  for (const candidate of candidates) {
    let realBase: string | null = null;
    try {
      realBase = await realpath(/*turbopackIgnore: true*/ candidate.path);
    } catch {
      realBase = null;
    }
    const lexicalBase = path.resolve(/*turbopackIgnore: true*/ candidate.path);

    if (realBase && realTarget && isWithin(realBase, realTarget)) {
      const rel = path.relative(realBase, realTarget);
      matched.push({
        root: candidate,
        relInside: rel.length === 0 ? "." : rel,
        rankLen: normalizeForCompare(realBase).length,
      });
      continue;
    }
    if (realBase && isWithin(realBase, lexicalTarget)) {
      const rel = path.relative(realBase, lexicalTarget);
      matched.push({
        root: candidate,
        relInside: rel.length === 0 ? "." : rel,
        rankLen: normalizeForCompare(realBase).length,
      });
      continue;
    }
    if (isWithin(lexicalBase, lexicalTarget)) {
      const rel = path.relative(lexicalBase, lexicalTarget);
      matched.push({
        root: candidate,
        relInside: rel.length === 0 ? "." : rel,
        rankLen: normalizeForCompare(lexicalBase).length,
      });
    }
  }

  if (matched.length === 0) return null;
  // Most-specific (deepest) matching root wins when workspaces nest.
  matched.sort((a, b) => b.rankLen - a.rankLen);
  return { root: matched[0]!.root, relInside: matched[0]!.relInside };
}

async function resolveAcrossRootsInternal(
  inputPath: string,
  action: "read" | "write",
  mode: "path" | "create",
  opts: MultiRootResolveOptions = {},
): Promise<JailPathResult> {
  if (inputPath.includes("\0")) {
    return invalidPath("Path contains a NUL byte.");
  }
  const trimmed = inputPath.trim();
  if (trimmed.length === 0) {
    return invalidPath("Path is empty.");
  }

  const primaryRoot =
    opts.primaryRoot !== undefined ? opts.primaryRoot : getHostFileRoot();
  const extraRoots =
    opts.extraRoots !== undefined ? opts.extraRoots : getHostFileExtraRoots();

  const candidates: CandidateRoot[] = [
    ...extraRoots.map((r) => ({ ...r, isPrimary: false })),
    ...(primaryRoot
      ? [{ path: primaryRoot, access: "rw" as const, isPrimary: true }]
      : []),
  ];

  const sessionFiles = opts.sessionFiles ?? [];

  if (candidates.length === 0 && sessionFiles.length === 0) {
    return unconfiguredRootErr();
  }

  // Bare "/" or "\\" always targets the primary workspace root itself.
  if (trimmed === "/" || trimmed === "\\") {
    if (!primaryRoot) return unconfiguredRootErr();
    return mode === "create"
      ? resolveCreateInJail(primaryRoot, ".")
      : resolveInJail(primaryRoot, ".", action);
  }

  if (isAbsoluteHostPath(trimmed)) {
    // Check single-file session grants first (exact file match, strictly read-only).
    if (sessionFiles.length > 0 && mode === "path") {
      const lexicalTarget = path.resolve(/*turbopackIgnore: true*/ trimmed);
      let realTarget: string | null = null;
      let isSymlink = false;
      try {
        const st = await lstat(/*turbopackIgnore: true*/ lexicalTarget);
        if (st.isSymbolicLink()) {
          isSymlink = true;
        } else {
          realTarget = await realpath(/*turbopackIgnore: true*/ lexicalTarget);
        }
      } catch {
        realTarget = null;
      }

      const normLex = normalizeForCompare(lexicalTarget);
      const normReal = realTarget ? normalizeForCompare(realTarget) : null;
      let matchedSessionFile: string | null = null;
      for (const granted of sessionFiles) {
        const normGrant = normalizeForCompare(granted);
        if (normLex === normGrant || (normReal && normReal === normGrant)) {
          matchedSessionFile = granted;
          break;
        }
      }

      if (matchedSessionFile) {
        if (isSymlink) {
          return {
            ok: false,
            error: "PATH_ESCAPE",
            message: `Cannot ${action} "${trimmed}": symbolic links are not allowed.`,
          };
        }
        if (
          await overlapsDesktopUserData(
            matchedSessionFile,
            opts.desktopUserDataDir,
          )
        ) {
          return {
            ok: false,
            error: "PATH_ESCAPE",
            message:
              `Cannot ${action} "${trimmed}": path overlaps Nango's protected ` +
              "application data directory.",
          };
        }
        if (action === "write") {
          return {
            ok: false,
            error: "READ_ONLY_MOUNT",
            message:
              `Cannot write "${trimmed}": session-attached chat files are read-only.`,
          };
        }
        const resolvedAbs = realTarget ?? matchedSessionFile;
        return {
          ok: true,
          absPath: resolvedAbs,
          relPath: toPosixPath(resolvedAbs),
          rootRelativePath: path.basename(resolvedAbs),
          isRootSelf: false,
        };
      }
    }

    const matched = await matchAuthorizedRoot(trimmed, candidates);
    if (matched) {
      const { root, relInside } = matched;

      // SECURITY: Never let an extra workspace touch Nango's desktop userData dir.
      if (!root.isPrimary) {
        if (await overlapsDesktopUserData(root.path, opts.desktopUserDataDir)) {
          return {
            ok: false,
            error: "PATH_ESCAPE",
            message:
              `Cannot ${action} "${trimmed}": workspace overlaps Nango's protected ` +
              "application data directory.",
          };
        }
      }

      if (action === "write" && root.access === "ro") {
        const displayName = root.label ? `${root.label} (${root.path})` : root.path;
        return {
          ok: false,
          error: "READ_ONLY_MOUNT",
          message:
            `Cannot write "${trimmed}": workspace "${displayName}" is configured ` +
            "as read-only (ro). Ask the user to switch it to read-write in Admin → Config " +
            "if writes are intended — do not retry.",
        };
      }

      const resolved =
        mode === "create"
          ? await resolveCreateInJail(root.path, relInside)
          : await resolveInJail(root.path, relInside, action);
      if (!resolved.ok) return resolved;

      if (root.isPrimary) {
        return resolved;
      }

      const rootRel = resolved.rootRelativePath ?? resolved.relPath;
      return {
        ok: true,
        absPath: resolved.absPath,
        relPath: toPosixPath(resolved.absPath),
        rootRelativePath: rootRel,
        isRootSelf: rootRel === "",
      };
    }

    if (extraRoots.length > 0 && isExplicitHostAbsolutePath(trimmed)) {
      return {
        ok: false,
        error: "PATH_ESCAPE",
        message:
          `Cannot ${action} "${trimmed}": the path is outside all authorized ` +
          "host-file workspaces (`host.file.root` and `host.file.extra_roots`).",
      };
    }
  }

  // Relative path (or single-segment leading-slash shorthand like "/notes.md"):
  // always resolved against the primary workspace `host.file.root`.
  if (!primaryRoot) {
    return {
      ok: false,
      error: "ROOT_NOT_CONFIGURED",
      message:
        `Relative path "${trimmed}" requires \`host.file.root\` to be configured, ` +
        "or pass an absolute path inside an authorized extra workspace.",
    };
  }
  return mode === "create"
    ? resolveCreateInJail(primaryRoot, trimmed)
    : resolveInJail(primaryRoot, trimmed, action);
}

/**
 * Resolve a path across `host.file.root` (primary) and `host.file.extra_roots`
 * (extra workspaces with per-root `ro`/`rw` enforcement).
 */
export async function resolveAcrossRoots(
  inputPath: string,
  action: "read" | "write",
  opts?: MultiRootResolveOptions,
): Promise<JailPathResult> {
  return resolveAcrossRootsInternal(inputPath, action, "path", opts);
}

/**
 * Resolve a `create_folder` target across `host.file.root` and `host.file.extra_roots`
 * with `ro`/`rw` enforcement and deepest-existing-ancestor containment.
 */
export async function resolveCreateAcrossRoots(
  inputPath: string,
  opts?: MultiRootResolveOptions,
): Promise<JailPathResult> {
  return resolveAcrossRootsInternal(inputPath, "write", "create", opts);
}

/** Containment test: `child` is `parent` itself or below it. */
export function isWithin(parent: string, child: string): boolean {
  const normParent = normalizeForCompare(parent);
  const normChild = normalizeForCompare(child);
  if (normChild === normParent) return true;
  return normChild.startsWith(normParent + path.sep);
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(/*turbopackIgnore: true*/ value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Root-relative posix display path. */
function toRelPath(root: string, absPath: string): string {
  const rel = path.relative(root, absPath);
  return rel.split(path.sep).join("/");
}

function isNotFound(err: unknown): boolean {
  return hasErrorCode(err, "ENOENT");
}

function isNotDir(err: unknown): boolean {
  return hasErrorCode(err, "ENOTDIR");
}

function hasErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: string }).code === code
  );
}
