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
import { folderManifestSchema } from "@/lib/folder-import/manifest";
import { assertBodyWithinCap } from "@/lib/folder-import/preflight";
import {
  createSkillImportCollector,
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

  // 2. Run the shared skill collector so SKILL.md and helper files enforce the
  //    exact same allowlist, path legality, NUL-byte, and byte-budget rules as
  //    local and GitHub imports.
  const collector = createSkillImportCollector();
  for (const entry of body.entries) {
    const plan = collector.prepareFile(entry.path);
    if (plan.kind === "fatal") throw plan.error;
    if (plan.kind !== "read") continue;
    const contentErr = plan.accept(Buffer.from(entry.contentBase64, "base64"));
    if (contentErr) throw contentErr;
  }

  const { skillMdText, files, skipped, blocked } = collector.finish();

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
