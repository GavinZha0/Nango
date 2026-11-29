/**
 * POST /api/kb/import-local — import a local knowledge folder directly from
 * disk in Nango Desktop (`NANGO_DESKTOP === "1"`), recording its path in
 * `kb_collection.source` so subsequent imports can pre-locate the folder.
 *
 * See docs/kb.md.
 */

import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";

import { withEditor } from "@/lib/http/route-handlers";
import { parseBody } from "@/lib/http/validation";
import {
  executeKbImport,
  KB_SOURCE_MAX_CHARS,
  kbConflictStrategySchema,
  readLocalKbDirectory,
} from "@/lib/kb/import-service.server";
import { collectionNameSchema } from "@/lib/kb/validation";

const ROUTE = "/api/kb/import-local";

const localKbImportSchema = z
  .object({
    dirPath: z.string().trim().min(1).max(KB_SOURCE_MAX_CHARS),
    conflictStrategy: kbConflictStrategySchema,
    customName: collectionNameSchema.optional(),
  })
  .strict();

export const POST = withEditor(ROUTE, async ({ req, session }) => {
  const body = await parseBody(req, localKbImportSchema);
  const { name, files, skipped, blocked } = await readLocalKbDirectory(body.dirPath);

  const result = await executeKbImport({
    name,
    files,
    skipped,
    blocked,
    conflictStrategy: body.conflictStrategy,
    customName: body.customName,
    source: body.dirPath,
    session,
  });

  return NextResponse.json(result.payload, { status: result.status });
});
