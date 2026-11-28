/**
 * POST /api/skills/import-local — import a local skill directory directly from
 * disk in Nango Desktop (`NANGO_DESKTOP === "1"`), recording its path in
 * `skill.source` so subsequent imports can pre-locate the folder.
 *
 * See docs/skills.md.
 */

import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";

import { withEditor } from "@/lib/http/route-handlers";
import { parseBody } from "@/lib/http/validation";
import {
  executeSkillImport,
  readLocalSkillDirectory,
  SKILL_SOURCE_MAX_CHARS,
  skillConflictStrategySchema,
} from "@/lib/skills/import-service.server";

const ROUTE = "/api/skills/import-local";

const localSkillImportSchema = z
  .object({
    dirPath: z.string().trim().min(1).max(SKILL_SOURCE_MAX_CHARS),
    conflictStrategy: skillConflictStrategySchema,
    customName: z.string().trim().min(1).optional(),
  })
  .strict();

export const POST = withEditor(ROUTE, async ({ req, session }) => {
  const body = await parseBody(req, localSkillImportSchema);
  const { skillMdText, files, skipped, blocked } = await readLocalSkillDirectory(
    body.dirPath,
  );

  const result = await executeSkillImport({
    skillMdText,
    files,
    skipped,
    blocked,
    conflictStrategy: body.conflictStrategy,
    customName: body.customName,
    source: body.dirPath,
    userId: session.user.id,
  });

  return NextResponse.json(result.payload, { status: result.status });
});
