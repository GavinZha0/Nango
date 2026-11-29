/**
 * POST /api/kb/import — import a folder of text files as one knowledge collection.
 *
 * Transport, path legality, noise handling and byte budgets come from
 * `@/lib/folder-import`; corpus validation, name-collision negotiation, diff
 * calculation, and transactional persistence live in
 * `src/lib/kb/import-service.server.ts`.
 *
 * See docs/kb.md.
 */

import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";

import { withEditor } from "@/lib/http/route-handlers";
import { parseBody } from "@/lib/http/validation";
import { folderManifestSchema } from "@/lib/folder-import/manifest";
import { assertBodyWithinCap, walkEntries } from "@/lib/folder-import/preflight";
import { MAX_PAGES_PER_COLLECTION, PAGE_MAX_BYTES } from "@/lib/kb/budgets";
import { classifyKbImportPath, textDecodeProblem } from "@/lib/kb/import-policy";
import {
  executeKbImport,
  KB_IMPORT_MAX_TOTAL_BYTES,
  kbConflictStrategySchema,
} from "@/lib/kb/import-service.server";
import { pathProblem } from "@/lib/kb/paths";
import { collectionNameSchema } from "@/lib/kb/validation";

const ROUTE = "/api/kb/import";

// Same request ceiling as a skill import: base64 is a fixed 4/3 factor over the
// 10 MB decoded cap, and the extra headroom has to still be enforced before
// `req.json()` buffers the body.
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;

const importSchema = z
  .object({
    name: collectionNameSchema,
    entries: folderManifestSchema.shape.entries,
    conflictStrategy: kbConflictStrategySchema,
    customName: collectionNameSchema.optional(),
  })
  .strict();

export const POST = withEditor(ROUTE, async ({ req, session }) => {
  assertBodyWithinCap(req, MAX_REQUEST_BYTES);
  const body = await parseBody(req, importSchema);

  const { files, skipped, blocked } = walkEntries(body.entries, {
    caps: {
      // A collection is one folder, so the corpus budgets *are* the upload caps.
      maxFiles: MAX_PAGES_PER_COLLECTION(),
      maxFileBytes: PAGE_MAX_BYTES(),
      maxTotalBytes: KB_IMPORT_MAX_TOTAL_BYTES,
    },
    admit: classifyKbImportPath,
    // The same segment rules the editor enforces: an over-deep or empty-segment
    // path from a foreign tree fails here, with the path in the report.
    validatePath: (path) => pathProblem(path),
    // The walker proves "no NUL"; this proves the bytes are UTF-8 at all.
    validateContent: (_path, content) => textDecodeProblem(content),
  });

  const result = await executeKbImport({
    name: body.name,
    files,
    skipped,
    blocked,
    conflictStrategy: body.conflictStrategy,
    customName: body.customName,
    session,
  });

  return NextResponse.json(result.payload, { status: result.status });
});
