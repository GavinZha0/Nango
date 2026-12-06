/**
 * Session-scoped read-only chat file grants for dual-mode attachments:
 *  - Desktop: zero-copy link to an existing local host file (`linkDesktopSessionFile`)
 *  - Web / Docker: upload into a per-user isolated temp directory (`saveWebSessionFile`)
 *
 * SECURITY:
 *  - Every grant is bound to `userId` and strictly read-only.
 *  - Desktop links reject symlinks, directories, `<userData>` (`secrets.bin`/`pgdata`),
 *    Nango's own application root, and sensitive credential files.
 *  - Web uploads are written outside `host.file.root` under `<uploadBaseDir>/<userId>/<id>/`
 *    and automatically reaped after TTL expiry.
 */

import "server-only";

import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getDesktopUserDataDir } from "@/lib/constants/desktop-paths";
import { isWithin } from "@/lib/host-files/jail.server";
import { ApiError } from "@/lib/http/route-handlers";

import {
  classifyChatAttachment,
  formatAttachmentByteLimit,
  resolveChatAttachmentMimeType,
  SESSION_FILE_URL_PREFIX,
} from "./attachments";

export interface SessionFileGrant {
  readonly id: string;
  readonly userId: string;
  readonly source: "desktop-link" | "web-upload";
  readonly kind: "text" | "document";
  readonly absPath: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Directory to clean up on expiry (set only for `web-upload`). */
  readonly cleanupDir?: string;
}

const DEFAULT_SESSION_FILE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_GRANTS_PER_USER = 200;

// SECURITY: Block direct linking of secret/credential files even if a user
// accidentally drags them into chat on Desktop.
const SENSITIVE_BASENAME_RE =
  /^(?:\.env(?:\.(?!(?:example|sample|template|dist)$)[a-zA-Z0-9._-]+)?|secrets\.bin|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_[a-z0-9._-]+|login\.keychain(?:-db)?)$/i;
const SENSITIVE_PATH_SEGMENT_RE =
  /(?:^|[/\\])(?:\.ssh[/\\]id_[a-z0-9._-]+|\.aws[/\\]credentials|\.docker[/\\]config\.json)$/i;

interface SessionFileStoreState {
  grants: Map<string, SessionFileGrant>;
  gcTimer?: ReturnType<typeof setInterval>;
}

const globalForSessionFiles = globalThis as typeof globalThis & {
  __nango_session_files?: SessionFileStoreState;
};

function getStore(): SessionFileStoreState {
  if (!globalForSessionFiles.__nango_session_files) {
    const state: SessionFileStoreState = { grants: new Map() };
    const timer = setInterval(() => {
      void cleanupExpiredSessionFiles();
    }, CLEANUP_INTERVAL_MS);
    timer.unref?.();
    state.gcTimer = timer;
    globalForSessionFiles.__nango_session_files = state;
  }
  return globalForSessionFiles.__nango_session_files;
}

function defaultUploadBaseDir(): string {
  const fromEnv = process.env.NANGO_CHAT_UPLOADS_DIR?.trim();
  if (fromEnv) return fromEnv;
  return path.join(os.tmpdir(), "nango-chat-uploads");
}

function sanitizeSegment(raw: string, fallback: string): string {
  const base = path.basename(raw.trim());
  const cleaned = base
    .replace(/[^\w.\-\u4e00-\u9fff() ]+/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 160) : fallback;
}

function sanitizeUserDirSegment(userId: string): string {
  const cleaned = userId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned.slice(0, 80) : "user";
}

function isSensitiveHostFilePath(absPath: string): boolean {
  const base = path.basename(absPath);
  if (SENSITIVE_BASENAME_RE.test(base)) return true;
  if (SENSITIVE_PATH_SEGMENT_RE.test(absPath)) return true;
  return false;
}

async function resolveComparable(target: string): Promise<string> {
  try {
    return await realpath(/*turbopackIgnore: true*/ target);
  } catch {
    return path.resolve(/*turbopackIgnore: true*/ target);
  }
}

async function evictOldestIfOverQuota(userId: string): Promise<void> {
  const store = getStore();
  const userGrants: SessionFileGrant[] = [];
  for (const g of store.grants.values()) {
    if (g.userId === userId) userGrants.push(g);
  }
  if (userGrants.length < MAX_GRANTS_PER_USER) return;
  userGrants.sort((a, b) => a.createdAt - b.createdAt);
  const toDrop = userGrants.slice(0, userGrants.length - MAX_GRANTS_PER_USER + 1);
  for (const g of toDrop) {
    store.grants.delete(g.id);
    if (g.cleanupDir) {
      await rm(/*turbopackIgnore: true*/ g.cleanupDir, {
        recursive: true,
        force: true,
      }).catch(() => {});
    }
  }
}

/**
 * Remove expired session-file grants and delete their Web-uploaded temp files.
 */
export async function cleanupExpiredSessionFiles(
  now: number = Date.now(),
): Promise<number> {
  const store = getStore();
  let removed = 0;
  for (const [id, grant] of store.grants.entries()) {
    if (grant.expiresAt <= now) {
      store.grants.delete(id);
      removed += 1;
      if (grant.cleanupDir) {
        await rm(/*turbopackIgnore: true*/ grant.cleanupDir, {
          recursive: true,
          force: true,
        }).catch(() => {});
      }
    }
  }
  return removed;
}

/**
 * Desktop-only zero-copy link: validate an existing host file and grant
 * temporary read-only access scoped to `userId`.
 */
export async function linkDesktopSessionFile(input: {
  userId: string;
  rawPath: string;
  mimeType?: string;
  maxBytes: number;
  ttlMs?: number;
  isDesktop?: boolean;
  desktopUserDataDir?: string | null;
  appRootDir?: string | null;
}): Promise<SessionFileGrant> {
  const isDesktop = input.isDesktop ?? process.env.NANGO_DESKTOP === "1";
  if (!isDesktop) {
    throw new ApiError(
      "FORBIDDEN",
      403,
      "Desktop local file linking is only available in Nango Desktop.",
    );
  }

  const trimmed = input.rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || !path.isAbsolute(trimmed)) {
    throw new ApiError(
      "VALIDATION_FAILED",
      400,
      "A valid absolute local file path is required.",
    );
  }

  let st;
  try {
    st = await lstat(/*turbopackIgnore: true*/ trimmed);
  } catch {
    throw new ApiError(
      "NOT_FOUND",
      404,
      `Local file "${path.basename(trimmed)}" does not exist or is inaccessible.`,
    );
  }

  if (st.isSymbolicLink()) {
    throw new ApiError(
      "VALIDATION_FAILED",
      400,
      "Symbolic links cannot be attached.",
    );
  }
  if (!st.isFile()) {
    throw new ApiError(
      "VALIDATION_FAILED",
      400,
      "Only individual files can be attached (folders are not supported yet).",
    );
  }

  const realAbs = await realpath(/*turbopackIgnore: true*/ trimmed);
  const filename = path.basename(realAbs);

  if (isSensitiveHostFilePath(realAbs)) {
    throw new ApiError(
      "FORBIDDEN",
      403,
      `File "${filename}" is protected and cannot be attached.`,
    );
  }

  const userDataDir =
    input.desktopUserDataDir !== undefined
      ? input.desktopUserDataDir
      : getDesktopUserDataDir();
  if (userDataDir) {
    const realUserData = await resolveComparable(userDataDir);
    if (isWithin(realUserData, realAbs)) {
      throw new ApiError(
        "FORBIDDEN",
        403,
        "Files inside Nango's application data directory cannot be attached.",
      );
    }
  }

  const appRootDir =
    input.appRootDir !== undefined ? input.appRootDir : process.cwd();
  if (appRootDir) {
    const realAppRoot = await resolveComparable(appRootDir);
    if (
      isWithin(realAppRoot, realAbs) &&
      path.basename(realAbs).toLowerCase().startsWith(".env")
    ) {
      throw new ApiError(
        "FORBIDDEN",
        403,
        "Protected environment files cannot be attached.",
      );
    }
  }

  const kind = classifyChatAttachment(filename, input.mimeType);
  if (kind !== "text" && kind !== "document") {
    throw new ApiError(
      "VALIDATION_FAILED",
      400,
      `Unsupported file type for "${filename}". Supported: text/code files and PDF/Office documents.`,
    );
  }

  if (st.size > input.maxBytes) {
    throw new ApiError(
      "VALIDATION_FAILED",
      400,
      `File "${filename}" exceeds the ${formatAttachmentByteLimit(input.maxBytes)} limit.`,
    );
  }

  await cleanupExpiredSessionFiles();
  await evictOldestIfOverQuota(input.userId);

  const now = Date.now();
  const id = randomUUID();
  const grant: SessionFileGrant = {
    id,
    userId: input.userId,
    source: "desktop-link",
    kind,
    absPath: realAbs,
    filename,
    sizeBytes: st.size,
    mimeType: resolveChatAttachmentMimeType(filename, input.mimeType, kind),
    createdAt: now,
    expiresAt: now + (input.ttlMs ?? DEFAULT_SESSION_FILE_TTL_MS),
  };
  getStore().grants.set(id, grant);
  return grant;
}

/**
 * Web / Docker upload: persist an uploaded file into a per-user isolated temp
 * directory outside `host.file.root` and return its read-only session grant.
 */
export async function saveWebSessionFile(input: {
  userId: string;
  filename: string;
  bytes: Uint8Array;
  mimeType?: string;
  maxBytes: number;
  ttlMs?: number;
  uploadBaseDir?: string;
}): Promise<SessionFileGrant> {
  const safeName = sanitizeSegment(input.filename, "upload.txt");
  const kind = classifyChatAttachment(safeName, input.mimeType);
  if (kind !== "text" && kind !== "document") {
    throw new ApiError(
      "VALIDATION_FAILED",
      400,
      `Unsupported file type for "${safeName}". Supported: text/code files and PDF/Office documents.`,
    );
  }

  if (input.bytes.byteLength > input.maxBytes) {
    throw new ApiError(
      "VALIDATION_FAILED",
      400,
      `File "${safeName}" exceeds the ${formatAttachmentByteLimit(input.maxBytes)} limit.`,
    );
  }

  await cleanupExpiredSessionFiles();
  await evictOldestIfOverQuota(input.userId);

  const id = randomUUID();
  const baseDir = input.uploadBaseDir ?? defaultUploadBaseDir();
  const entryDir = path.join(baseDir, sanitizeUserDirSegment(input.userId), id);
  await mkdir(/*turbopackIgnore: true*/ entryDir, { recursive: true, mode: 0o700 });

  const destPath = path.join(entryDir, safeName);
  await writeFile(/*turbopackIgnore: true*/ destPath, input.bytes, { mode: 0o600 });
  const realAbs = await realpath(/*turbopackIgnore: true*/ destPath);

  const now = Date.now();
  const grant: SessionFileGrant = {
    id,
    userId: input.userId,
    source: "web-upload",
    kind,
    absPath: realAbs,
    filename: safeName,
    sizeBytes: input.bytes.byteLength,
    mimeType: resolveChatAttachmentMimeType(safeName, input.mimeType, kind),
    createdAt: now,
    expiresAt: now + (input.ttlMs ?? DEFAULT_SESSION_FILE_TTL_MS),
    cleanupDir: entryDir,
  };
  getStore().grants.set(id, grant);
  return grant;
}

/**
 * Look up a session-file grant strictly scoped to `userId`.
 */
export function getSessionFileGrantForUser(
  userId: string | undefined,
  id: string,
  now: number = Date.now(),
): SessionFileGrant | null {
  if (!userId) return null;
  const store = getStore();
  const grant = store.grants.get(id);
  if (!grant) return null;
  if (grant.expiresAt <= now) {
    store.grants.delete(id);
    if (grant.cleanupDir) {
      void rm(/*turbopackIgnore: true*/ grant.cleanupDir, {
        recursive: true,
        force: true,
      }).catch(() => {});
    }
    return null;
  }
  if (grant.userId !== userId) return null;
  return grant;
}

/**
 * Resolve all valid read-only file paths granted to `userId` for the given IDs.
 */
export function resolveSessionFilePathsForUser(
  userId: string | undefined,
  ids: readonly string[],
): string[] {
  if (!userId || ids.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    const grant = getSessionFileGrantForUser(userId, id);
    if (!grant) continue;
    if (!seen.has(grant.absPath)) {
      seen.add(grant.absPath);
      out.push(grant.absPath);
    }
  }
  return out;
}

/** Format public response payload for `/api/chat/session-files/*`. */
export function toSessionFileDto(grant: SessionFileGrant) {
  return {
    id: grant.id,
    url: `${SESSION_FILE_URL_PREFIX}${grant.id}`,
    filename: grant.filename,
    sizeBytes: grant.sizeBytes,
    mimeType: grant.mimeType,
    kind: grant.kind,
    source: grant.source,
  };
}

/** Test-only helper to clear all in-memory grants. */
export function _clearSessionFilesForTest(): void {
  getStore().grants.clear();
}
