/**
 * POST /api/skills/market/install — install one curated skill from the built-in
 * Skill Market by fetching its public GitHub folder tarball in memory and
 * feeding it into the shared `executeSkillImport` pipeline.
 *
 * See docs/skills.md.
 */

import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";

import { ApiError, withEditor } from "@/lib/http/route-handlers";
import { parseBody } from "@/lib/http/validation";
import { findSkillMarketItem } from "@/lib/skills/market-catalog";
import { parseGitHubSkillUrl } from "@/lib/skills/github-source";
import { fetchGitHubSkillFolder } from "@/lib/skills/github-fetch.server";
import {
  executeSkillImport,
  SKILL_SOURCE_MAX_CHARS,
  skillConflictStrategySchema,
} from "@/lib/skills/import-service.server";

const ROUTE = "/api/skills/market/install";

const marketInstallSchema = z
  .object({
    marketId: z.string().trim().min(1),
    conflictStrategy: skillConflictStrategySchema,
    customName: z.string().trim().min(1).optional(),
  })
  .strict();

export const POST = withEditor(ROUTE, async ({ req, session }) => {
  const body = await parseBody(req, marketInstallSchema);

  const item = findSkillMarketItem(body.marketId);
  if (!item) {
    throw new ApiError(
      "NOT_FOUND",
      404,
      `Unknown market skill: "${body.marketId}".`,
    );
  }

  const parsedRef = parseGitHubSkillUrl(item.url);
  if (!parsedRef) {
    throw new ApiError(
      "INTERNAL",
      500,
      `Market skill "${item.id}" has an invalid GitHub URL.`,
    );
  }

  const fetched = await fetchGitHubSkillFolder(parsedRef, {
    signal: req.signal,
  });

  const source =
    item.url.length <= SKILL_SOURCE_MAX_CHARS
      ? item.url
      : item.url.slice(0, SKILL_SOURCE_MAX_CHARS);

  const result = await executeSkillImport({
    skillMdText: fetched.skillMdText,
    files: fetched.files,
    skipped: fetched.skipped,
    blocked: fetched.blocked,
    conflictStrategy: body.conflictStrategy,
    customName: body.customName,
    source,
    userId: session.user.id,
  });

  return NextResponse.json(result.payload, { status: result.status });
});
