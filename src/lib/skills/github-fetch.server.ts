/**
 * Fetch a skill folder from a public GitHub repository tarball in memory.
 *
 * Streams `codeload.github.com/<owner>/<repo>/tar.gz/<ref>` directly into
 * `tar.Parser` — no `git` binary, no `npx`, and no host temp directory.
 * Returns `LocalSkillDirectoryRead` so callers feed straight into
 * `executeSkillImport`. See docs/skills.md.
 */

import "server-only";

import { Parser as TarParser, type ReadEntry } from "tar";

import { ApiError } from "@/lib/http/route-handlers";
import {
  isUnsafeImportPath,
  noiseReason,
  validateTextBytes,
} from "@/lib/folder-import/manifest";
import type { ImportFile } from "@/lib/folder-import/preflight";
import { classifyImportPath, validateImageBytes } from "@/lib/skills/import-policy";
import type { LocalSkillDirectoryRead } from "@/lib/skills/import-service.server";
import { parseSkillMd } from "@/lib/skills/parser";
import { alphabeticCompare } from "@/lib/utils/sort";
import {
  InvalidSkillPathError,
  MAX_FILE_BYTES,
  MAX_FILES_PER_SKILL,
  MAX_TOTAL_BYTES_PER_SKILL,
  validateSkillFilePath,
} from "@/lib/skills/storage/skill-storage";
import {
  buildGitHubTarballUrl,
  type ParsedGitHubSkillRef,
} from "@/lib/skills/github-url";

/** Default download cap for a repository tarball (50 MiB compressed). */
const DEFAULT_MAX_TARBALL_BYTES = 50 * 1024 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

/**
 * Strip the single top-level `<repo>-<ref>/` directory prefix that GitHub
 * tarballs wrap every file in.
 */
function stripTarTopDir(rawPath: string): string | null {
  const normalized = rawPath.replace(/^\.\//, "").replace(/^\/+/, "");
  const slashIdx = normalized.indexOf("/");
  if (slashIdx === -1) return null;
  const rest = normalized.slice(slashIdx + 1).replace(/\/+$/, "");
  return rest.length > 0 ? rest : null;
}

/**
 * Extract one skill directory (`packDir`, or `""` for repo root) from a
 * GitHub `.tar.gz` (or `.tar`) buffer in memory under the exact same allowlist,
 * path legality, and byte-budget rules as local folder import.
 */
export async function extractSkillFromTarball(
  tarBuffer: Buffer,
  packDir: string,
): Promise<LocalSkillDirectoryRead> {
  const normalizedPackDir = packDir.replace(/^\/+|\/+$/g, "");
  const packPrefix = normalizedPackDir ? `${normalizedPackDir}/` : "";

  const maxFiles = MAX_FILES_PER_SKILL();
  const maxFileBytes = MAX_FILE_BYTES();
  const maxTotalBytes = MAX_TOTAL_BYTES_PER_SKILL();

  let skillMdText: string | null = null;
  const files: ImportFile[] = [];
  const skipped: string[] = [];
  const blocked: Array<{ path: string; reason: string }> = [];
  let totalBytes = 0;
  let fatalError: ApiError | null = null;

  await new Promise<void>((resolve, reject) => {
    const parser = new TarParser({
      onReadEntry(entry: ReadEntry) {
        if (fatalError) {
          entry.resume();
          return;
        }

        const repoRel = stripTarTopDir(entry.path);
        if (!repoRel) {
          entry.resume();
          return;
        }

        let relPath: string;
        if (packPrefix) {
          if (!repoRel.startsWith(packPrefix)) {
            entry.resume();
            return;
          }
          relPath = repoRel.slice(packPrefix.length);
        } else {
          relPath = repoRel;
        }

        if (!relPath) {
          entry.resume();
          return;
        }

        // SECURITY: never follow symlinks or hard links from remote tarballs.
        if (entry.type === "SymbolicLink" || entry.type === "Link") {
          entry.resume();
          if (noiseReason(relPath)) {
            skipped.push(relPath);
          } else {
            blocked.push({ path: relPath, reason: "symbolic link" });
          }
          return;
        }

        if (entry.type !== "File") {
          entry.resume();
          return;
        }

        if (relPath === "SKILL.md") {
          if (entry.size > maxFileBytes) {
            fatalError = new ApiError(
              "BAD_REQUEST",
              413,
              `File SKILL.md exceeds ${maxFileBytes / 1024} KB limit.`,
            );
            entry.resume();
            return;
          }
          const chunks: Buffer[] = [];
          entry.on("data", (chunk: Buffer) => chunks.push(chunk));
          entry.on("end", () => {
            const buf = Buffer.concat(chunks);
            if (buf.byteLength > maxFileBytes) {
              fatalError = new ApiError(
                "BAD_REQUEST",
                413,
                `File SKILL.md exceeds ${maxFileBytes / 1024} KB limit.`,
              );
              return;
            }
            const textErr = validateTextBytes(buf);
            if (textErr) {
              blocked.push({ path: relPath, reason: textErr });
              return;
            }
            skillMdText = buf.toString("utf-8");
          });
          return;
        }

        if (isUnsafeImportPath(relPath)) {
          fatalError = new ApiError(
            "BAD_REQUEST",
            400,
            `Invalid path in folder: ${relPath}`,
          );
          entry.resume();
          return;
        }

        const admission = classifyImportPath(relPath);
        if (admission.action === "ignore") {
          skipped.push(relPath);
          entry.resume();
          return;
        }
        if (admission.action === "block") {
          blocked.push({
            path: relPath,
            reason: admission.reason ?? "unsupported file type",
          });
          entry.resume();
          return;
        }

        try {
          validateSkillFilePath(relPath);
        } catch (err) {
          if (err instanceof InvalidSkillPathError) {
            blocked.push({ path: relPath, reason: "invalid path" });
            entry.resume();
            return;
          }
          throw err;
        }

        if (files.length >= maxFiles) {
          fatalError = new ApiError(
            "BAD_REQUEST",
            413,
            `Upload exceeds ${maxFiles} file limit.`,
          );
          entry.resume();
          return;
        }

        if (entry.size > maxFileBytes) {
          fatalError = new ApiError(
            "BAD_REQUEST",
            413,
            `File ${relPath} exceeds ${maxFileBytes / 1024} KB limit.`,
          );
          entry.resume();
          return;
        }

        totalBytes += entry.size;
        if (totalBytes > maxTotalBytes) {
          fatalError = new ApiError(
            "BAD_REQUEST",
            413,
            `Total size exceeds ${maxTotalBytes / 1024 / 1024} MB limit.`,
          );
          entry.resume();
          return;
        }

        const chunks: Buffer[] = [];
        entry.on("data", (chunk: Buffer) => chunks.push(chunk));
        entry.on("end", () => {
          const content = Buffer.concat(chunks);
          if (content.byteLength > maxFileBytes) {
            fatalError = new ApiError(
              "BAD_REQUEST",
              413,
              `File ${relPath} exceeds ${maxFileBytes / 1024} KB limit.`,
            );
            return;
          }
          if (admission.action === "allow-text") {
            const textErr = validateTextBytes(content);
            if (textErr) {
              blocked.push({ path: relPath, reason: textErr });
              return;
            }
          } else {
            const imgErr = validateImageBytes(relPath, content);
            if (imgErr) {
              blocked.push({ path: relPath, reason: imgErr });
              return;
            }
          }
          files.push({ path: relPath, content });
        });
      },
    });

    parser.on("error", (err: Error) => reject(err));
    parser.on("end", () => resolve());
    parser.end(tarBuffer);
  }).catch((err: unknown) => {
    if (err instanceof ApiError) throw err;
    const msg = err instanceof Error ? err.message : "Failed to extract tarball";
    throw new ApiError("BAD_GATEWAY", 502, `Failed to unpack GitHub archive: ${msg}`);
  });

  if (fatalError) {
    throw fatalError;
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  return { skillMdText, files, skipped, blocked };
}

export interface DiscoveredGitHubSkill {
  packDir: string;
  name: string;
  description: string;
}

/**
 * Scan a GitHub repository tarball in memory and return every folder containing
 * a `SKILL.md` (skipping dotfiles and tool-noise directories).
 */
export async function discoverSkillsInTarball(
  tarBuffer: Buffer,
): Promise<DiscoveredGitHubSkill[]> {
  const maxFileBytes = MAX_FILE_BYTES();
  const candidates: DiscoveredGitHubSkill[] = [];

  await new Promise<void>((resolve, reject) => {
    const parser = new TarParser({
      onReadEntry(entry: ReadEntry) {
        if (entry.type !== "File") {
          entry.resume();
          return;
        }
        const repoRel = stripTarTopDir(entry.path);
        if (!repoRel || (repoRel !== "SKILL.md" && !repoRel.endsWith("/SKILL.md"))) {
          entry.resume();
          return;
        }

        const packDir =
          repoRel === "SKILL.md" ? "" : repoRel.slice(0, -"/SKILL.md".length);
        if (packDir && noiseReason(packDir)) {
          entry.resume();
          return;
        }
        if (entry.size > maxFileBytes) {
          entry.resume();
          return;
        }

        const chunks: Buffer[] = [];
        entry.on("data", (chunk: Buffer) => chunks.push(chunk));
        entry.on("end", () => {
          const buf = Buffer.concat(chunks);
          const fallbackName =
            packDir.split("/").filter(Boolean).pop() || "skill";
          let name = fallbackName;
          let description = "";
          if (!validateTextBytes(buf)) {
            try {
              const parsed = parseSkillMd(buf.toString("utf-8"));
              name = parsed.frontmatter.name;
              description = parsed.frontmatter.description;
            } catch {
              // Keep fallback folder name so the user can still see the entry
              // and get the real parse error if they choose to import it.
            }
          }
          candidates.push({ packDir, name, description });
        });
      },
    });

    parser.on("error", (err: Error) => reject(err));
    parser.on("end", () => resolve());
    parser.end(tarBuffer);
  }).catch((err: unknown) => {
    if (err instanceof ApiError) throw err;
    const msg = err instanceof Error ? err.message : "Failed to inspect tarball";
    throw new ApiError("BAD_GATEWAY", 502, `Failed to unpack GitHub archive: ${msg}`);
  });

  candidates.sort(
    (a, b) => alphabeticCompare(a.name, b.name) || alphabeticCompare(a.packDir, b.packDir),
  );
  return candidates;
}

/**
 * Match a `--skill` / `@skill` selector against discovered skills in a repo
 * (case-insensitive against frontmatter `name`, folder basename, or `packDir`).
 */
export function matchSkillCandidate(
  candidates: readonly DiscoveredGitHubSkill[],
  selector: string,
): DiscoveredGitHubSkill | null {
  const needle = selector.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
  if (!needle) return null;

  const exactName = candidates.find((c) => c.name.toLowerCase() === needle);
  if (exactName) return exactName;

  const exactDir = candidates.find((c) => c.packDir.toLowerCase() === needle);
  if (exactDir) return exactDir;

  const byBasename = candidates.find((c) => {
    const base = c.packDir.split("/").filter(Boolean).pop() ?? "";
    return base.toLowerCase() === needle;
  });
  return byBasename ?? null;
}

export interface FetchGitHubSkillOptions {
  timeoutMs?: number;
  maxTarballBytes?: number;
  signal?: AbortSignal;
}

/**
 * Download a public GitHub repository tarball into memory (bounded by
 * `maxTarballBytes` and `timeoutMs`).
 */
export async function downloadGitHubTarball(
  ref: Pick<ParsedGitHubSkillRef, "owner" | "repo" | "ref">,
  opts: FetchGitHubSkillOptions = {},
): Promise<Buffer> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxTarballBytes = opts.maxTarballBytes ?? DEFAULT_MAX_TARBALL_BYTES;
  const tarballUrl = buildGitHubTarballUrl({ ...ref, packDir: "" });

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, timeoutSignal])
    : timeoutSignal;

  let res: Response;
  try {
    res = await fetch(tarballUrl, {
      redirect: "follow",
      signal,
      headers: {
        "User-Agent": "nango-skill-market",
        Accept: "application/gzip, application/octet-stream",
      },
    });
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    throw new ApiError(
      "BAD_GATEWAY",
      502,
      isTimeout
        ? `Timed out fetching skill archive from GitHub (${Math.round(timeoutMs / 1000)}s).`
        : `Failed to reach GitHub: ${err instanceof Error ? err.message : "network error"}`,
    );
  }

  if (res.status === 404) {
    throw new ApiError(
      "NOT_FOUND",
      404,
      `GitHub repository or branch not found: ${ref.owner}/${ref.repo} (${ref.ref}).`,
    );
  }
  if (!res.ok) {
    throw new ApiError(
      "BAD_GATEWAY",
      502,
      `GitHub returned HTTP ${res.status} when downloading ${ref.owner}/${ref.repo}.`,
    );
  }

  const contentLength = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxTarballBytes) {
    throw new ApiError(
      "BAD_REQUEST",
      413,
      `GitHub archive exceeds ${Math.round(maxTarballBytes / 1024 / 1024)} MB limit.`,
    );
  }

  const reader = res.body?.getReader();
  if (!reader) {
    throw new ApiError("BAD_GATEWAY", 502, "GitHub returned an empty response body.");
  }

  const chunks: Uint8Array[] = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    received += value.byteLength;
    if (received > maxTarballBytes) {
      await reader.cancel().catch(() => {});
      throw new ApiError(
        "BAD_REQUEST",
        413,
        `GitHub archive exceeds ${Math.round(maxTarballBytes / 1024 / 1024)} MB limit.`,
      );
    }
    chunks.push(value);
  }

  return Buffer.concat(
    chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
  );
}

/**
 * Download a public GitHub repository tarball and extract the requested skill
 * folder into memory.
 */
export async function fetchGitHubSkillFolder(
  ref: ParsedGitHubSkillRef,
  opts: FetchGitHubSkillOptions = {},
): Promise<LocalSkillDirectoryRead> {
  const tarBuffer = await downloadGitHubTarball(ref, opts);
  return extractSkillFromTarball(tarBuffer, ref.packDir);
}
