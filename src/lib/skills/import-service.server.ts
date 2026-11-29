/**
 * Shared skill folder-import pipeline — used by both browser manifest upload
 * (`POST /api/skills/import`) and Nango Desktop direct folder read
 * (`POST /api/skills/import-local`).
 *
 * See docs/skills.md.
 */

import "server-only";

import fs from "node:fs/promises";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/lib/db";
import { BuiltinAgentToolTable, SkillTable } from "@/lib/db/schema";
import { ApiError } from "@/lib/http/route-handlers";
import { invalidateForSkillChange } from "@/lib/cache/invalidation";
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
import { guessContentType } from "@/lib/folder-import/mime";
import {
  parseSkillMd,
  SkillParseError,
  buildSuffixedSkillName,
  isValidSkillName,
  rewriteSkillNameInSkillMd,
  findMissingSshScripts,
  describeMissingSshScripts,
  findMissingDeclaredScripts,
  describeMissingDeclaredScripts,
} from "@/lib/skills/parser";
import { getDbSkillStorage } from "@/lib/skills/storage";
import {
  describeUnusableSshScript,
  readSshScriptSource,
} from "@/lib/skills/ssh-script-source";
import {
  validateSkillFilePath,
  InvalidSkillPathError,
  MAX_FILE_BYTES,
  MAX_FILES_PER_SKILL,
  MAX_TOTAL_BYTES_PER_SKILL,
} from "@/lib/skills/storage/skill-storage";
import { classifyImportPath, validateImageBytes } from "@/lib/skills/import-policy";

export const SKILL_SOURCE_MAX_CHARS = 512;

export const skillConflictStrategySchema = z
  .enum(["fail", "overwrite", "rename"])
  .optional()
  .default("fail");

export type SkillConflictStrategy = z.infer<typeof skillConflictStrategySchema>;

export interface LocalSkillDirectoryRead {
  skillMdText: string | null;
  files: ImportFile[];
  skipped: string[];
  blocked: Array<{ path: string; reason: string }>;
}

const MAX_DIR_DEPTH = 32;

export type SkillFilePlan =
  | { kind: "skip" }
  | { kind: "block" }
  | { kind: "fatal"; error: ApiError }
  | { kind: "read"; accept: (content: Buffer) => ApiError | null };

export interface SkillImportCollector {
  addSymlink: (relPath: string) => void;
  addSkipped: (relPath: string) => void;
  prepareFile: (relPath: string, declaredSize?: number) => SkillFilePlan;
  finish: () => LocalSkillDirectoryRead;
}

/**
 * Shared file-admission and byte-budget state machine for all skill folder
 * imports (browser manifest, Desktop local directory, and GitHub tarballs).
 */
export function createSkillImportCollector(): SkillImportCollector {
  const maxFiles = MAX_FILES_PER_SKILL();
  const maxFileBytes = MAX_FILE_BYTES();
  const maxTotalBytes = MAX_TOTAL_BYTES_PER_SKILL();

  let skillMdText: string | null = null;
  const filesByPath = new Map<string, ImportFile>();
  const skipped: string[] = [];
  const blocked: Array<{ path: string; reason: string }> = [];
  let totalBytes = 0;

  return {
    addSymlink(relPath: string): void {
      if (noiseReason(relPath)) {
        skipped.push(relPath);
      } else {
        blocked.push({ path: relPath, reason: "symbolic link" });
      }
    },

    addSkipped(relPath: string): void {
      skipped.push(relPath);
    },

    prepareFile(relPath: string, declaredSize?: number): SkillFilePlan {
      if (relPath === "SKILL.md") {
        if (declaredSize !== undefined && declaredSize > maxFileBytes) {
          return {
            kind: "fatal",
            error: new ApiError(
              "BAD_REQUEST",
              413,
              `File SKILL.md exceeds ${maxFileBytes / 1024} KB limit.`,
            ),
          };
        }
        return {
          kind: "read",
          accept(buf: Buffer): ApiError | null {
            if (buf.byteLength > maxFileBytes) {
              return new ApiError(
                "BAD_REQUEST",
                413,
                `File SKILL.md exceeds ${maxFileBytes / 1024} KB limit.`,
              );
            }
            const textErr = validateTextBytes(buf);
            if (textErr) {
              blocked.push({ path: relPath, reason: textErr });
              return null;
            }
            skillMdText = buf.toString("utf-8");
            return null;
          },
        };
      }

      if (isUnsafeImportPath(relPath)) {
        return {
          kind: "fatal",
          error: new ApiError("BAD_REQUEST", 400, `Invalid path in upload: ${relPath}`),
        };
      }

      const admission = classifyImportPath(relPath);
      if (admission.action === "ignore") {
        skipped.push(relPath);
        return { kind: "skip" };
      }
      if (admission.action === "block") {
        blocked.push({
          path: relPath,
          reason: admission.reason ?? "unsupported file type",
        });
        return { kind: "block" };
      }

      try {
        validateSkillFilePath(relPath);
      } catch (err) {
        if (err instanceof InvalidSkillPathError) {
          blocked.push({ path: relPath, reason: "invalid path" });
          return { kind: "block" };
        }
        throw err;
      }

      const prev = filesByPath.get(relPath);
      if (!prev && filesByPath.size >= maxFiles) {
        return {
          kind: "fatal",
          error: new ApiError(
            "BAD_REQUEST",
            413,
            `Upload exceeds ${maxFiles} file limit.`,
          ),
        };
      }

      if (declaredSize !== undefined) {
        if (declaredSize > maxFileBytes) {
          return {
            kind: "fatal",
            error: new ApiError(
              "BAD_REQUEST",
              413,
              `File ${relPath} exceeds ${maxFileBytes / 1024} KB limit.`,
            ),
          };
        }
        const projectedTotal =
          totalBytes - (prev?.content.byteLength ?? 0) + declaredSize;
        if (projectedTotal > maxTotalBytes) {
          return {
            kind: "fatal",
            error: new ApiError(
              "BAD_REQUEST",
              413,
              `Total size exceeds ${maxTotalBytes / 1024 / 1024} MB limit.`,
            ),
          };
        }
      }

      return {
        kind: "read",
        accept(content: Buffer): ApiError | null {
          if (content.byteLength > maxFileBytes) {
            return new ApiError(
              "BAD_REQUEST",
              413,
              `File ${relPath} exceeds ${maxFileBytes / 1024} KB limit.`,
            );
          }
          const currentPrev = filesByPath.get(relPath);
          const nextTotal =
            totalBytes - (currentPrev?.content.byteLength ?? 0) + content.byteLength;
          if (nextTotal > maxTotalBytes) {
            return new ApiError(
              "BAD_REQUEST",
              413,
              `Total size exceeds ${maxTotalBytes / 1024 / 1024} MB limit.`,
            );
          }
          if (admission.action === "allow-text") {
            const textErr = validateTextBytes(content);
            if (textErr) {
              blocked.push({ path: relPath, reason: textErr });
              return null;
            }
          } else {
            const imgErr = validateImageBytes(relPath, content);
            if (imgErr) {
              blocked.push({ path: relPath, reason: imgErr });
              return null;
            }
          }
          totalBytes = nextTotal;
          filesByPath.set(relPath, { path: relPath, content });
          return null;
        },
      };
    },

    finish(): LocalSkillDirectoryRead {
      const files = Array.from(filesByPath.values()).sort((a, b) =>
        a.path.localeCompare(b.path),
      );
      return { skillMdText, files, skipped, blocked };
    },
  };
}

/**
 * Walk a local skill directory on disk (Nango Desktop only) and collect its
 * `SKILL.md` + helper files under the exact same allowlist, path legality, and
 * byte-budget rules enforced on browser uploads.
 *
 * SECURITY: Desktop-only (`NANGO_DESKTOP === "1"`). Symlinks inside the folder
 * are never followed so a crafted skill directory cannot exfiltrate files
 * outside the picked folder.
 */
export async function readLocalSkillDirectory(
  dirPath: string,
): Promise<LocalSkillDirectoryRead> {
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

  const collector = createSkillImportCollector();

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
        collector.addSymlink(relPath);
        continue;
      }

      if (entry.isDirectory()) {
        if (noiseReason(relPath)) {
          collector.addSkipped(`${relPath}/`);
          continue;
        }
        await walk(absPath, relPath, depth + 1);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const stat = await fs.stat(absPath);
      const plan = collector.prepareFile(relPath, stat.size);
      if (plan.kind === "fatal") throw plan.error;
      if (plan.kind !== "read") continue;

      const contentErr = plan.accept(await fs.readFile(absPath));
      if (contentErr) throw contentErr;
    }
  }

  await walk(trimmed, "", 0);
  return collector.finish();
}

function randomDigits(len: number): string {
  const min = 10 ** (len - 1);
  const span = 9 * min;
  return String(min + Math.floor(Math.random() * span));
}

async function findOwnedSkillByName(
  userId: string,
  name: string,
): Promise<{ id: string; version: string } | null> {
  const rows = await db
    .select({ id: SkillTable.id, version: SkillTable.version })
    .from(SkillTable)
    .where(and(eq(SkillTable.name, name), eq(SkillTable.createdBy, userId)))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return { id: row.id, version: row.version ?? "1.0.0" };
}

export interface ExecuteSkillImportInput {
  skillMdText: string | null;
  files: ImportFile[];
  skipped: string[];
  blocked: Array<{ path: string; reason: string }>;
  conflictStrategy: SkillConflictStrategy;
  customName?: string;
  /** Origin path persisted on create/overwrite when provided (desktop import). */
  source?: string;
  userId: string;
}

export interface ExecuteSkillImportResult {
  status: 200 | 201;
  payload: Record<string, unknown>;
}

export async function executeSkillImport(
  input: ExecuteSkillImportInput,
): Promise<ExecuteSkillImportResult> {
  const { files, skipped, blocked, conflictStrategy, customName, source, userId } = input;
  let skillMdText = input.skillMdText;

  // 1. Refuse blocked entries or file/folder name collisions.
  assertNoBlocked(blocked);
  assertNoPathKindClash(files);

  // 2. Parse and validate SKILL.md.
  if (!skillMdText) {
    throw new ApiError(
      "BAD_REQUEST",
      400,
      "The folder must contain a SKILL.md at its root.",
    );
  }
  let parsed;
  try {
    parsed = parseSkillMd(skillMdText);
  } catch (err) {
    if (err instanceof SkillParseError) {
      throw new ApiError("VALIDATION_FAILED", 400, err.message);
    }
    throw err;
  }

  // 3. scripts-on-ssh / scripts-on-db entries must be backed by a file in this upload.
  if (parsed.frontmatter.scriptsOnSsh?.length) {
    const available = files.map((f) => f.path);
    const missing = findMissingSshScripts(
      parsed.frontmatter.scriptsOnSsh,
      available,
    );
    if (missing.length > 0) {
      throw new ApiError(
        "VALIDATION_FAILED",
        400,
        describeMissingSshScripts(missing, available),
      );
    }
  }
  if (parsed.frontmatter.scriptsOnDb?.length) {
    const available = files.map((f) => f.path);
    const missing = findMissingDeclaredScripts(
      parsed.frontmatter.scriptsOnDb,
      available,
    );
    if (missing.length > 0) {
      throw new ApiError(
        "VALIDATION_FAILED",
        400,
        describeMissingDeclaredScripts(missing, available, "scripts-on-db"),
      );
    }
  }

  // 4. Declared scripts must be strict UTF-8 text.
  const declaredSshScripts = new Set(parsed.frontmatter.scriptsOnSsh ?? []);
  const declaredDbScripts = new Set(parsed.frontmatter.scriptsOnDb ?? []);
  for (const file of files) {
    if (!declaredSshScripts.has(file.path) && !declaredDbScripts.has(file.path)) {
      continue;
    }
    const decoded = readSshScriptSource(file.content);
    if (!decoded.ok) {
      throw new ApiError(
        "VALIDATION_FAILED",
        400,
        declaredSshScripts.has(file.path)
          ? describeUnusableSshScript(file.path, decoded.reason)
          : `${file.path} is not valid UTF-8 or contains NUL bytes; ` +
            "re-save it as UTF-8 before declaring it in scripts-on-db.",
      );
    }
  }

  // 5. Name collision check (per-creator uniqueness) + conflict resolution.
  const existing = await findOwnedSkillByName(userId, parsed.frontmatter.name);
  const storage = getDbSkillStorage();

  if (existing && conflictStrategy === "overwrite") {
    await storage.overwriteCustom({
      skillId: existing.id,
      skillMd: skillMdText,
      ...(source !== undefined ? { source } : {}),
      updatedBy: userId,
      files: files.map((f) => ({
        path: f.path,
        content: f.content,
        contentType: guessContentType(f.path) ?? undefined,
      })),
    });

    await invalidateForSkillChange(existing.id);

    const [updated] = await db
      .select()
      .from(SkillTable)
      .where(eq(SkillTable.id, existing.id))
      .limit(1);

    return {
      status: 200,
      payload: {
        ...updated,
        filesImported: files.length,
        skipped,
        overwritten: true,
      },
    };
  }

  if (conflictStrategy === "rename") {
    let targetName = customName;
    if (targetName) {
      if (!isValidSkillName(targetName)) {
        throw new ApiError(
          "VALIDATION_FAILED",
          400,
          `Skill name must be a kebab-case slug (a-z, 0-9, -, _; up to 64 chars). Got: ${targetName}`,
        );
      }
      const taken = await findOwnedSkillByName(userId, targetName);
      if (taken) {
        throw new ApiError(
          "CONFLICT",
          409,
          `You already own a skill named "${targetName}".`,
          { existingId: taken.id, existingName: targetName },
        );
      }
    } else if (existing) {
      let candidate: string | null = null;
      for (let attempt = 0; attempt < 12; attempt++) {
        const suffix = `_${randomDigits(attempt < 8 ? 3 : 5)}`;
        const next = buildSuffixedSkillName(parsed.frontmatter.name, suffix);
        if (!(await findOwnedSkillByName(userId, next))) {
          candidate = next;
          break;
        }
      }
      if (!candidate) {
        throw new ApiError(
          "CONFLICT",
          409,
          `Could not allocate a unique name for "${parsed.frontmatter.name}".`,
        );
      }
      targetName = candidate;
    }

    if (targetName && targetName !== parsed.frontmatter.name) {
      skillMdText = rewriteSkillNameInSkillMd(skillMdText, targetName);
      parsed = parseSkillMd(skillMdText);
    }
  } else if (existing) {
    const boundRows = await db
      .select({ id: BuiltinAgentToolTable.id })
      .from(BuiltinAgentToolTable)
      .where(eq(BuiltinAgentToolTable.skillId, existing.id));
    throw new ApiError(
      "CONFLICT",
      409,
      `You already own a skill named "${parsed.frontmatter.name}".`,
      {
        existingId: existing.id,
        existingName: parsed.frontmatter.name,
        existingVersion: existing.version,
        incomingVersion: parsed.frontmatter.version,
        boundAgentCount: boundRows.length,
      },
    );
  }

  // 6. Persist new skill row + helper files.
  const { id } = await storage.createCustom({
    skillMd: skillMdText,
    visibility: "private",
    ...(source !== undefined ? { source } : {}),
    createdBy: userId,
  });

  for (const f of files) {
    await storage.putFile({
      skillId: id,
      path: f.path,
      content: f.content,
      contentType: guessContentType(f.path) ?? undefined,
    });
  }

  await invalidateForSkillChange(id);

  const [row] = await db
    .select()
    .from(SkillTable)
    .where(eq(SkillTable.id, id))
    .limit(1);

  return {
    status: 201,
    payload: { ...row, filesImported: files.length, skipped },
  };
}
