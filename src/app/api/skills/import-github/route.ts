/**
 * POST /api/skills/import-github — import a skill directly from a public
 * GitHub URL, `owner/repo` shorthand, or `npx skills add ...` command.
 *
 * Downloads the repository tarball once in memory, discovers skills when no
 * folder path is specified (returning `{ needsSelection: true, candidates }`
 * for multi-skill repositories), and feeds the chosen folder straight into
 * `executeSkillImport`. See docs/skills.md.
 */

import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";

import { ApiError, withEditor } from "@/lib/http/route-handlers";
import { parseBody } from "@/lib/http/validation";
import { isUnsafeImportPath } from "@/lib/folder-import/manifest";
import {
  buildGitHubSkillSourceUrl,
  parseGitHubImportInput,
} from "@/lib/skills/github-source";
import {
  discoverSkillsInTarball,
  downloadGitHubTarball,
  extractSkillFromTarball,
  fetchGitHubSkillFolder,
  matchSkillCandidate,
} from "@/lib/skills/github-fetch.server";
import {
  executeSkillImport,
  SKILL_SOURCE_MAX_CHARS,
  skillConflictStrategySchema,
  type LocalSkillDirectoryRead,
} from "@/lib/skills/import-service.server";

const ROUTE = "/api/skills/import-github";

const importGitHubSchema = z
  .object({
    input: z.string().trim().min(1, "GitHub URL or command is required.").max(2048),
    selectedPackDir: z.string().trim().max(256).optional(),
    selectedRef: z.string().trim().min(1).max(128).optional(),
    conflictStrategy: skillConflictStrategySchema,
    customName: z.string().trim().min(1).optional(),
  })
  .strict();

export const POST = withEditor(ROUTE, async ({ req, session }) => {
  const body = await parseBody(req, importGitHubSchema);

  const parsed = parseGitHubImportInput(body.input);
  if (!parsed) {
    throw new ApiError(
      "VALIDATION_FAILED",
      400,
      "Enter a public GitHub URL (e.g. https://github.com/owner/repo/tree/main/skills/name), "
        + "owner/repo shorthand, or an `npx skills add ...` command.",
    );
  }

  if (body.selectedPackDir !== undefined && body.selectedPackDir !== "") {
    if (isUnsafeImportPath(body.selectedPackDir)) {
      throw new ApiError(
        "VALIDATION_FAILED",
        400,
        `Invalid skill folder path: ${body.selectedPackDir}`,
      );
    }
  }

  let effectiveRef = body.selectedRef ?? parsed.ref;
  let targetPackDir: string;
  let fetched: LocalSkillDirectoryRead;

  if (body.selectedPackDir !== undefined) {
    targetPackDir = body.selectedPackDir;
    fetched = await fetchGitHubSkillFolder(
      {
        owner: parsed.owner,
        repo: parsed.repo,
        ref: effectiveRef,
        packDir: targetPackDir,
      },
      { signal: req.signal },
    );
  } else if (parsed.packDir && !parsed.skillName) {
    targetPackDir = parsed.packDir;
    fetched = await fetchGitHubSkillFolder(
      {
        owner: parsed.owner,
        repo: parsed.repo,
        ref: effectiveRef,
        packDir: targetPackDir,
      },
      { signal: req.signal },
    );
  } else if (parsed.atToken) {
    // `owner/repo@token` in the skills.sh ecosystem may mean either a skill
    // name on the default branch or a git ref (tag/branch/SHA). Check HEAD for
    // a matching skill first, then fall back to treating `atToken` as a ref.
    const headTar = await downloadGitHubTarball(
      { owner: parsed.owner, repo: parsed.repo, ref: "HEAD" },
      { signal: req.signal },
    );
    const headCandidates = await discoverSkillsInTarball(headTar);
    const matchedInHead = matchSkillCandidate(headCandidates, parsed.atToken);

    let tarBuffer: Buffer;
    if (matchedInHead) {
      tarBuffer = headTar;
      effectiveRef = "HEAD";
      targetPackDir = matchedInHead.packDir;
    } else {
      try {
        tarBuffer = await downloadGitHubTarball(
          { owner: parsed.owner, repo: parsed.repo, ref: parsed.atToken },
          { signal: req.signal },
        );
        effectiveRef = parsed.atToken;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          throw new ApiError(
            "NOT_FOUND",
            404,
            `Skill or ref "${parsed.atToken}" not found in ${parsed.owner}/${parsed.repo}.`,
          );
        }
        throw err;
      }

      const refCandidates = await discoverSkillsInTarball(tarBuffer);
      if (refCandidates.length === 0) {
        throw new ApiError(
          "BAD_REQUEST",
          400,
          `No SKILL.md found in ${parsed.owner}/${parsed.repo} (${effectiveRef}).`,
        );
      }
      if (refCandidates.length > 1) {
        return NextResponse.json({
          needsSelection: true,
          repo: `${parsed.owner}/${parsed.repo}`,
          ref: effectiveRef,
          candidates: refCandidates,
        });
      }
      targetPackDir = refCandidates[0].packDir;
    }
    fetched = await extractSkillFromTarball(tarBuffer, targetPackDir);
  } else {
    const tarBuffer = await downloadGitHubTarball(
      { owner: parsed.owner, repo: parsed.repo, ref: effectiveRef },
      { signal: req.signal },
    );
    const candidates = await discoverSkillsInTarball(tarBuffer);
    if (candidates.length === 0) {
      throw new ApiError(
        "BAD_REQUEST",
        400,
        `No SKILL.md found in ${parsed.owner}/${parsed.repo}.`,
      );
    }

    if (parsed.skillName) {
      const matched = matchSkillCandidate(candidates, parsed.skillName);
      if (!matched) {
        throw new ApiError(
          "NOT_FOUND",
          404,
          `Skill "${parsed.skillName}" not found in ${parsed.owner}/${parsed.repo}.`,
        );
      }
      targetPackDir = matched.packDir;
    } else if (candidates.length === 1) {
      targetPackDir = candidates[0].packDir;
    } else {
      return NextResponse.json({
        needsSelection: true,
        repo: `${parsed.owner}/${parsed.repo}`,
        ref: effectiveRef,
        candidates,
      });
    }
    fetched = await extractSkillFromTarball(tarBuffer, targetPackDir);
  }

  const fullSourceUrl = buildGitHubSkillSourceUrl({
    owner: parsed.owner,
    repo: parsed.repo,
    ref: effectiveRef,
    packDir: targetPackDir,
  });
  const source =
    fullSourceUrl.length <= SKILL_SOURCE_MAX_CHARS
      ? fullSourceUrl
      : fullSourceUrl.slice(0, SKILL_SOURCE_MAX_CHARS);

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
