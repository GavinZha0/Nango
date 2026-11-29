/**
 * Shared KB folder-import pipeline — used by both browser manifest upload
 * (`POST /api/kb/import`) and Nango Desktop direct folder read
 * (`POST /api/kb/import-local`).
 *
 * See docs/kb.md.
 */

import "server-only";

import fs from "node:fs/promises";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/lib/db";
import {
  BuiltinAgentToolTable,
  KbCollectionTable,
  KbPageTable,
} from "@/lib/db/schema";
import { ApiError, type Session } from "@/lib/http/route-handlers";
import { canDeleteResource } from "@/lib/auth/permissions";
import {
  isUnsafeImportPath,
  noiseReason,
  validateTextBytes,
} from "@/lib/folder-import/manifest";
import {
  assertNoBlocked,
  assertNoPathKindClash,
  type ImportFile,
} from "@/lib/folder-import/preflight";
import { MAX_PAGES_PER_COLLECTION, PAGE_MAX_BYTES } from "@/lib/kb/budgets";
import { derivePageDescription } from "@/lib/kb/digest";
import {
  classifyKbImportPath,
  kbContentType,
  textDecodeProblem,
} from "@/lib/kb/import-policy";
import { MAX_SOURCE_CHARS } from "@/lib/kb/limits";
import { pathProblem } from "@/lib/kb/paths";
import {
  importCollection,
  overwriteCollection,
  type ImportPageInput,
} from "@/lib/kb/service";
import {
  buildSuffixedKbName,
  KB_COLLECTION_NAME_RULE,
  kbSlugFromFolderName,
} from "@/lib/kb/validation";

export const KB_SOURCE_MAX_CHARS = MAX_SOURCE_CHARS;
export const KB_IMPORT_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_DIR_DEPTH = 32;

export const kbConflictStrategySchema = z
  .enum(["fail", "overwrite", "rename"])
  .optional()
  .default("fail");

export type KbConflictStrategy = z.infer<typeof kbConflictStrategySchema>;

export interface LocalKbDirectoryRead {
  name: string;
  files: ImportFile[];
  skipped: string[];
  blocked: Array<{ path: string; reason: string }>;
}

export interface KbCorpusDiff {
  existingPageCount: number;
  existingUpdatedAt: string | null;
  incomingPageCount: number;
  addedPages: number;
  updatedPages: number;
  unchangedPages: number;
  removedPages: number;
}

/**
 * Walk a local folder on disk (Nango Desktop only) and collect its text files
 * under the exact same KB allowlist, path legality, UTF-8 validity, and byte
 * budgets enforced on browser manifest uploads.
 *
 * SECURITY: Desktop-only (`NANGO_DESKTOP === "1"`). Symlinks inside the folder
 * are never followed so a crafted directory cannot exfiltrate files outside
 * the picked folder.
 */
export async function readLocalKbDirectory(
  dirPath: string,
): Promise<LocalKbDirectoryRead> {
  if (process.env.NANGO_DESKTOP !== "1") {
    throw new ApiError(
      "FORBIDDEN",
      403,
      "Local folder import is only available in Nango Desktop.",
    );
  }

  const trimmed = dirPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new ApiError("BAD_REQUEST", 400, "Invalid folder path.");
  }

  let rootStat;
  try {
    rootStat = await fs.stat(trimmed);
  } catch {
    throw new ApiError(
      "BAD_REQUEST",
      400,
      `Folder does not exist or cannot be read: ${trimmed}`,
    );
  }
  if (!rootStat.isDirectory()) {
    throw new ApiError(
      "BAD_REQUEST",
      400,
      `Path is not a directory: ${trimmed}`,
    );
  }

  const folderName = path.basename(trimmed);
  const slug = kbSlugFromFolderName(folderName);
  if (slug === null) {
    throw new ApiError(
      "BAD_REQUEST",
      400,
      `Cannot name a knowledge base from "${folderName}": ${KB_COLLECTION_NAME_RULE}.`,
    );
  }

  const maxFiles = MAX_PAGES_PER_COLLECTION();
  const maxFileBytes = PAGE_MAX_BYTES();
  const files: ImportFile[] = [];
  const skipped: string[] = [];
  const blocked: Array<{ path: string; reason: string }> = [];
  let totalBytes = 0;

  async function walk(absDir: string, relPrefix: string, depth: number): Promise<void> {
    if (depth > MAX_DIR_DEPTH) {
      throw new ApiError(
        "BAD_REQUEST",
        400,
        "Folder nesting depth exceeds limit.",
      );
    }

    const entries = await fs.readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = path.join(absDir, entry.name);

      if (entry.isSymbolicLink()) {
        if (noiseReason(relPath)) {
          skipped.push(relPath);
        } else {
          blocked.push({ path: relPath, reason: "symbolic link" });
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (noiseReason(relPath)) {
          skipped.push(`${relPath}/`);
          continue;
        }
        await walk(absPath, relPath, depth + 1);
        continue;
      }

      if (!entry.isFile()) continue;

      if (isUnsafeImportPath(relPath)) {
        throw new ApiError("BAD_REQUEST", 400, `Invalid path in upload: ${relPath}`);
      }

      const admission = classifyKbImportPath(relPath);
      if (admission.action === "ignore") {
        skipped.push(relPath);
        continue;
      }
      if (admission.action === "block") {
        blocked.push({
          path: relPath,
          reason: admission.reason ?? "unsupported file type",
        });
        continue;
      }

      const pathErr = pathProblem(relPath);
      if (pathErr) {
        blocked.push({ path: relPath, reason: pathErr });
        continue;
      }

      if (files.length >= maxFiles) {
        throw new ApiError(
          "BAD_REQUEST",
          413,
          `Upload exceeds ${maxFiles} file limit.`,
        );
      }

      const stat = await fs.stat(absPath);
      if (stat.size > maxFileBytes) {
        throw new ApiError(
          "BAD_REQUEST",
          413,
          `File ${relPath} exceeds ${maxFileBytes / 1024} KB limit.`,
        );
      }
      if (totalBytes + stat.size > KB_IMPORT_MAX_TOTAL_BYTES) {
        throw new ApiError(
          "BAD_REQUEST",
          413,
          `Upload exceeds ${KB_IMPORT_MAX_TOTAL_BYTES / (1024 * 1024)} MB total limit.`,
        );
      }

      const content = await fs.readFile(absPath);
      if (content.byteLength > maxFileBytes) {
        throw new ApiError(
          "BAD_REQUEST",
          413,
          `File ${relPath} exceeds ${maxFileBytes / 1024} KB limit.`,
        );
      }
      if (totalBytes + content.byteLength > KB_IMPORT_MAX_TOTAL_BYTES) {
        throw new ApiError(
          "BAD_REQUEST",
          413,
          `Upload exceeds ${KB_IMPORT_MAX_TOTAL_BYTES / (1024 * 1024)} MB total limit.`,
        );
      }

      const textErr = validateTextBytes(content) ?? textDecodeProblem(content);
      if (textErr) {
        blocked.push({ path: relPath, reason: textErr });
        continue;
      }

      totalBytes += content.byteLength;
      files.push({ path: relPath, content });
    }
  }

  await walk(trimmed, "", 0);
  return { name: slug, files, skipped, blocked };
}

function randomDigits(len: number): string {
  const min = 10 ** (len - 1);
  const span = 9 * min;
  return String(min + Math.floor(Math.random() * span));
}

interface CollectionByName {
  id: string;
  name: string;
  enabled: boolean;
  visibility: "private" | "public";
  createdBy: string | null;
  updatedAt?: Date | string | null;
}

async function findCollectionByName(
  name: string,
): Promise<CollectionByName | null> {
  const rows = await db
    .select({
      id: KbCollectionTable.id,
      name: KbCollectionTable.name,
      enabled: KbCollectionTable.enabled,
      visibility: KbCollectionTable.visibility,
      createdBy: KbCollectionTable.createdBy,
      updatedAt: KbCollectionTable.updatedAt,
    })
    .from(KbCollectionTable)
    .where(eq(KbCollectionTable.name, name))
    .limit(1);
  const row = rows[0];
  return row
    ? { ...row, visibility: row.visibility as "private" | "public" }
    : null;
}

/** How many agents would feel a corpus swap on this collection. */
async function countBoundAgents(collectionId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(BuiltinAgentToolTable)
    .where(eq(BuiltinAgentToolTable.kbCollectionId, collectionId));
  return row?.count ?? 0;
}

async function computeCorpusDiff(
  existing: CollectionByName,
  incoming: ImportPageInput[],
): Promise<KbCorpusDiff> {
  const existingRows = await db
    .select({
      path: KbPageTable.path,
      content: KbPageTable.content,
    })
    .from(KbPageTable)
    .where(eq(KbPageTable.collectionId, existing.id));

  const existingByPath = new Map<string, string>();
  for (const row of existingRows) {
    existingByPath.set(row.path, row.content);
  }

  const incomingPaths = new Set<string>();
  let addedPages = 0;
  let updatedPages = 0;
  let unchangedPages = 0;

  for (const page of incoming) {
    incomingPaths.add(page.path);
    const prev = existingByPath.get(page.path);
    if (prev === undefined) {
      addedPages++;
    } else if (prev !== page.content) {
      updatedPages++;
    } else {
      unchangedPages++;
    }
  }

  let removedPages = 0;
  for (const existingPath of existingByPath.keys()) {
    if (!incomingPaths.has(existingPath)) removedPages++;
  }

  const existingUpdatedAt =
    existing.updatedAt instanceof Date
      ? existing.updatedAt.toISOString()
      : typeof existing.updatedAt === "string"
        ? existing.updatedAt
        : null;

  return {
    existingPageCount: existingRows.length,
    existingUpdatedAt,
    incomingPageCount: incoming.length,
    addedPages,
    updatedPages,
    unchangedPages,
    removedPages,
  };
}

/**
 * The 409 the panel's conflict dialog is built from. `canOverwrite` is the
 * delete gate — a full corpus replacement is destructive enough that editing a
 * public collection must not imply it.
 */
async function throwNameConflict(
  existing: CollectionByName,
  incoming: ImportPageInput[],
  session: Session,
): Promise<never> {
  const boundAgentCount = await countBoundAgents(existing.id);
  const diff = await computeCorpusDiff(existing, incoming);
  throw new ApiError(
    "CONFLICT",
    409,
    `A knowledge base named "${existing.name}" already exists.`,
    {
      existingId: existing.id,
      existingName: existing.name,
      canOverwrite: canDeleteResource(existing, session),
      enabled: existing.enabled,
      boundAgentCount,
      ...diff,
    },
  );
}

async function allocateSuffixedName(base: string): Promise<string> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const suffix = `_${randomDigits(attempt < 8 ? 3 : 5)}`;
    const candidate = buildSuffixedKbName(base, suffix);
    if (!(await findCollectionByName(candidate))) {
      return candidate;
    }
  }
  throw new ApiError(
    "CONFLICT",
    409,
    `Could not allocate a unique name for "${base}".`,
  );
}

export interface ExecuteKbImportInput {
  name: string;
  files: ImportFile[];
  skipped: string[];
  blocked: Array<{ path: string; reason: string }>;
  conflictStrategy: KbConflictStrategy;
  customName?: string;
  /** Origin folder path (Desktop local import); omit on browser uploads. */
  source?: string;
  session: Session;
}

export interface ExecuteKbImportResult {
  status: 200 | 201;
  payload: Record<string, unknown>;
}

export async function executeKbImport(
  input: ExecuteKbImportInput,
): Promise<ExecuteKbImportResult> {
  const { name, files, skipped, blocked, conflictStrategy, customName, source, session } =
    input;

  assertNoBlocked(blocked);
  assertNoPathKindClash(files);

  if (files.length === 0) {
    throw new ApiError(
      "BAD_REQUEST",
      400,
      "Folder contains no importable text files.",
    );
  }

  const pages: ImportPageInput[] = files.map((file) => {
    const content: string = file.content.toString("utf8");
    const contentType = kbContentType(file.path);
    return {
      path: file.path,
      content,
      contentType,
      description: derivePageDescription(content, contentType),
    };
  });

  // Name-collision negotiation. A rename with a custom target looks that name
  // up; every other strategy is a collision on the submitted one.
  const lookupName =
    conflictStrategy === "rename" && customName ? customName : name;
  const existing = await findCollectionByName(lookupName);

  let targetName = lookupName;
  if (existing) {
    if (conflictStrategy === "overwrite") {
      if (!canDeleteResource(existing, session)) {
        throw new ApiError(
          "FORBIDDEN",
          403,
          `"${existing.name}" belongs to another user; only its owner or an admin can overwrite it.`,
        );
      }
      const collection = await overwriteCollection({
        collectionId: existing.id,
        ...(source !== undefined ? { source } : {}),
        pages,
        updatedBy: session.user.id,
      });
      return {
        status: 200,
        payload: {
          ...collection,
          pagesImported: pages.length,
          skipped,
          overwritten: true,
        },
      };
    }
    if (conflictStrategy === "rename" && !customName) {
      targetName = await allocateSuffixedName(name);
    } else {
      // "fail", or a rename onto a custom name that is itself taken — the
      // dialog stays open and the author picks another.
      await throwNameConflict(existing, pages, session);
    }
  }
  // `existing === null` with strategy "overwrite" means the collection was
  // deleted between the dialog and the retry: fall through to a fresh import.

  const collection = await importCollection({
    name: targetName,
    ...(source !== undefined ? { source } : {}),
    createdBy: session.user.id,
    pages,
  });

  return {
    status: 201,
    payload: { ...collection, pagesImported: pages.length, skipped },
  };
}
