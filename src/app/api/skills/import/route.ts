/**
 * POST /api/skills/import — import a folder of files as a custom skill.
 *
 * Transport, path legality, noise handling and byte budgets come from
 * `@/lib/folder-import`; the skills-specific part is the content allowlist
 * (`classifyImportPath`) and the `SKILL.md` → skill-row split.
 *
 * See docs/skills.md.
 */

import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";

import { withEditor } from "@/lib/http/route-handlers";
import { parseBody } from "@/lib/http/validation";
import {
  folderManifestSchema,
  type FolderEntry,
} from "@/lib/folder-import/manifest";
import {
  assertBodyWithinCap,
  walkEntries,
} from "@/lib/folder-import/preflight";
import {
  validateSkillFilePath,
  InvalidSkillPathError,
  MAX_FILE_BYTES,
  MAX_FILES_PER_SKILL,
  MAX_TOTAL_BYTES_PER_SKILL,
} from "@/lib/skills/storage/skill-storage";
import { classifyImportPath, validateImageBytes } from "@/lib/skills/import-policy";
import {
  executeSkillImport,
  skillConflictStrategySchema,
} from "@/lib/skills/import-service.server";

const ROUTE = "/api/skills/import";

// Request-body ceiling. base64 is a fixed 4/3 factor over the 10 MB decoded
// cap, plus JSON path overhead — 16 MB leaves comfortable headroom while
// still rejecting a hostile multi-hundred-MB body before `req.json()` reads it.
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;

const skillImportSchema = folderManifestSchema.extend({
  conflictStrategy: skillConflictStrategySchema,
  customName: z.string().trim().min(1).optional(),
});

export const POST = withEditor(ROUTE, async ({ req, session }) => {
  // 1. Reject an oversized body before buffering it.
  assertBodyWithinCap(req, MAX_REQUEST_BYTES);

  const body = await parseBody(req, skillImportSchema);

  // 2. SKILL.md is the skill's main document, stored on the row rather than as a
  //    helper file, so it leaves the manifest before the walker — which applies
  //    the helper-file path rules that reserve this name. A lowercase `skill.md`
  //    is not the main document and is refused as an invalid helper path.
  let skillMdText: string | null = null;
  const helperEntries: FolderEntry[] = [];
  for (const entry of body.entries) {
    if (entry.path === "SKILL.md") {
      skillMdText = Buffer.from(entry.contentBase64, "base64").toString("utf-8");
      continue;
    }
    helperEntries.push(entry);
  }

  const { files, skipped, blocked } = walkEntries(helperEntries, {
    caps: {
      maxFiles: MAX_FILES_PER_SKILL(),
      maxFileBytes: MAX_FILE_BYTES(),
      maxTotalBytes: MAX_TOTAL_BYTES_PER_SKILL(),
    },
    admit: classifyImportPath,
    validatePath: (path) => {
      try {
        validateSkillFilePath(path);
      } catch (err) {
        if (err instanceof InvalidSkillPathError) return "invalid path";
        throw err;
      }
      return null;
    },
    // The walker already scanned text for NUL bytes; images need magic-byte proof.
    validateContent: (path, content, action) =>
      action === "allow-image" ? validateImageBytes(path, content) : null,
  });

  const result = await executeSkillImport({
    skillMdText,
    files,
    skipped,
    blocked,
    conflictStrategy: body.conflictStrategy,
    customName: body.customName,
    userId: session.user.id,
  });

  return NextResponse.json(result.payload, { status: result.status });
});
