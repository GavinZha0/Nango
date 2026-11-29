/**
 * Fetch a skill folder from a public GitHub repository tarball in memory.
 *
 * Streams `codeload.github.com/<owner>/<repo>/tar.gz/<ref>` directly into
 * `tar.Parser` — no `git` binary, no `npx`, and no host temp directory.
 * Returns `LocalSkillDirectoryRead` so callers feed straight into
 * `executeSkillImport`. See docs/skills.md.
 */

import "server-only";

import zlib from "node:zlib";
import { Parser as TarParser, type ReadEntry } from "tar";

import { ApiError } from "@/lib/http/route-handlers";
import { noiseReason, validateTextBytes } from "@/lib/folder-import/manifest";
import {
  createSkillImportCollector,
  type LocalSkillDirectoryRead,
} from "@/lib/skills/import-service.server";
import { parseSkillMd } from "@/lib/skills/parser";
import { alphabeticCompare } from "@/lib/utils/sort";
import {
  MAX_FILE_BYTES,
  MAX_FILES_PER_SKILL,
  MAX_TOTAL_BYTES_PER_SKILL,
} from "@/lib/skills/storage/skill-storage";
import {
  buildGitHubTarballUrl,
  type ParsedGitHubSkillRef,
} from "@/lib/skills/github-source";

/** Default download cap for a repository tarball (50 MiB compressed). */
const DEFAULT_MAX_TARBALL_BYTES = 50 * 1024 * 1024;
/** Default decompressed byte ceiling when unpacking a tarball in memory (200 MiB). */
const DEFAULT_MAX_DECOMPRESSED_BYTES = 200 * 1024 * 1024;
const DEFAULT_MAX_DISCOVERED_SKILLS = 500;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const MAX_GITHUB_REDIRECTS = 5;
const MAX_API_DIR_DEPTH = 16;
const MAX_API_DIR_REQUESTS = 30;
const RAW_DOWNLOAD_CONCURRENCY = 6;

function isAllowedGitHubHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "github.com"
    || host.endsWith(".github.com")
    || host.endsWith(".githubusercontent.com")
  );
}

/** Internal sentinel signaling that Contents API failed transiently/rate-limited
 *  and the caller should fall back to downloading the repository tarball. */
class GitHubApiFallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubApiFallbackError";
  }
}

export interface TarballParseOptions {
  maxDecompressedBytes?: number;
  maxCandidates?: number;
}

/**
 * Stream a `.tar.gz` or raw `.tar` buffer through `tar.Parser` with a hard
 * decompressed-byte cap and immediate abort on fatal errors.
 */
async function parseTarBuffer(
  tarBuffer: Buffer,
  maxDecompressedBytes: number,
  onReadEntry: (entry: ReadEntry, abort: (err: ApiError) => void) => void,
): Promise<void> {
  const isGzip =
    tarBuffer.byteLength >= 2 && tarBuffer[0] === 0x1f && tarBuffer[1] === 0x8b;

  if (!isGzip && tarBuffer.byteLength > maxDecompressedBytes) {
    throw new ApiError(
      "BAD_REQUEST",
      413,
      `Decompressed GitHub archive exceeds ${Math.round(maxDecompressedBytes / 1024 / 1024)} MB limit.`,
    );
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let gunzip: zlib.Gunzip | null = null;
    let decompressedBytes = 0;

    const parser = new TarParser({
      onReadEntry(entry: ReadEntry) {
        if (settled) {
          entry.resume();
          return;
        }
        onReadEntry(entry, abortWith);
      },
    });

    function finishResolve(): void {
      if (settled) return;
      settled = true;
      resolve();
    }

    function abortWith(err: unknown): void {
      if (settled) return;
      settled = true;
      gunzip?.destroy();
      try {
        parser.abort(err instanceof Error ? err : new Error(String(err)));
      } catch {
        // Parser may already be aborted or ended.
      }
      reject(err);
    }

    parser.on("error", (err: Error) => abortWith(err));
    parser.on("end", () => finishResolve());

    if (isGzip) {
      // SECURITY: bound inflated bytes before tar parsing so a small gzip bomb
      // cannot OOM the single Node process.
      gunzip = zlib.createGunzip();
      gunzip.on("data", (chunk: Buffer) => {
        if (settled) return;
        decompressedBytes += chunk.byteLength;
        if (decompressedBytes > maxDecompressedBytes) {
          abortWith(
            new ApiError(
              "BAD_REQUEST",
              413,
              `Decompressed GitHub archive exceeds ${Math.round(maxDecompressedBytes / 1024 / 1024)} MB limit.`,
            ),
          );
          return;
        }
        parser.write(chunk);
      });
      gunzip.on("error", (err: Error) => abortWith(err));
      gunzip.on("end", () => {
        if (!settled) parser.end();
      });
      gunzip.end(tarBuffer);
    } else {
      const CHUNK_SIZE = 64 * 1024;
      for (let offset = 0; offset < tarBuffer.byteLength && !settled; offset += CHUNK_SIZE) {
        parser.write(tarBuffer.subarray(offset, offset + CHUNK_SIZE));
      }
      if (!settled) parser.end();
    }
  }).catch((err: unknown) => {
    if (err instanceof ApiError) throw err;
    const msg = err instanceof Error ? err.message : "Failed to extract tarball";
    throw new ApiError("BAD_GATEWAY", 502, `Failed to unpack GitHub archive: ${msg}`);
  });
}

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
  opts: TarballParseOptions = {},
): Promise<LocalSkillDirectoryRead> {
  const normalizedPackDir = packDir.replace(/^\/+|\/+$/g, "");
  const packPrefix = normalizedPackDir ? `${normalizedPackDir}/` : "";
  const maxDecompressedBytes =
    opts.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;

  const collector = createSkillImportCollector();

  await parseTarBuffer(tarBuffer, maxDecompressedBytes, (entry, abort) => {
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
      collector.addSymlink(relPath);
      return;
    }

    if (entry.type !== "File") {
      entry.resume();
      return;
    }

    const plan = collector.prepareFile(relPath, entry.size);
    if (plan.kind === "fatal") {
      abort(plan.error);
      entry.resume();
      return;
    }
    if (plan.kind !== "read") {
      entry.resume();
      return;
    }

    const chunks: Buffer[] = [];
    entry.on("data", (chunk: Buffer) => chunks.push(chunk));
    entry.on("end", () => {
      const contentErr = plan.accept(Buffer.concat(chunks));
      if (contentErr) abort(contentErr);
    });
  });

  return collector.finish();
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
  opts: TarballParseOptions = {},
): Promise<DiscoveredGitHubSkill[]> {
  const maxFileBytes = MAX_FILE_BYTES();
  const maxDecompressedBytes =
    opts.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  const maxCandidates = opts.maxCandidates ?? DEFAULT_MAX_DISCOVERED_SKILLS;
  const candidatesByDir = new Map<string, DiscoveredGitHubSkill>();

  await parseTarBuffer(tarBuffer, maxDecompressedBytes, (entry, abort) => {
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
    if (!candidatesByDir.has(packDir) && candidatesByDir.size >= maxCandidates) {
      abort(
        new ApiError(
          "BAD_REQUEST",
          413,
          `Repository exceeds ${maxCandidates} discovered skills limit.`,
        ),
      );
      entry.resume();
      return;
    }

    const chunks: Buffer[] = [];
    entry.on("data", (chunk: Buffer) => chunks.push(chunk));
    entry.on("end", () => {
      const buf = Buffer.concat(chunks);
      if (buf.byteLength > maxFileBytes) return;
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
      candidatesByDir.set(packDir, { packDir, name, description });
    });
  });

  const candidates = Array.from(candidatesByDir.values());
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

function createRequestSignal(opts: FetchGitHubSkillOptions): {
  signal: AbortSignal;
  timeoutMs: number;
} {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, timeoutSignal])
    : timeoutSignal;
  return { signal, timeoutMs };
}

/**
 * Fetch an HTTPS GitHub URL with manual redirect validation so neither initial
 * URLs (e.g. API `download_url`) nor redirect hops can pivot off GitHub hosts.
 */
async function fetchGitHubChecked(
  initialUrl: string,
  opts: { signal: AbortSignal; timeoutMs: number; accept: string },
): Promise<Response> {
  let parsedInitial: URL;
  try {
    parsedInitial = new URL(initialUrl);
  } catch {
    throw new ApiError("BAD_GATEWAY", 502, "Invalid GitHub request URL.");
  }
  if (
    parsedInitial.protocol !== "https:"
    || !isAllowedGitHubHost(parsedInitial.hostname)
  ) {
    throw new ApiError(
      "BAD_GATEWAY",
      502,
      `Refused request to disallowed host: ${parsedInitial.hostname || parsedInitial.protocol}.`,
    );
  }

  let currentUrl = parsedInitial.href;
  let res: Response | null = null;
  for (let hop = 0; hop <= MAX_GITHUB_REDIRECTS; hop++) {
    try {
      res = await fetch(currentUrl, {
        redirect: "manual",
        signal: opts.signal,
        headers: {
          "User-Agent": "nango-skill-market",
          Accept: opts.accept,
        },
      });
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === "TimeoutError";
      throw new ApiError(
        "BAD_GATEWAY",
        502,
        isTimeout
          ? `Timed out fetching skill files from GitHub (${Math.round(opts.timeoutMs / 1000)}s).`
          : `Failed to reach GitHub: ${err instanceof Error ? err.message : "network error"}`,
      );
    }

    if (res.status < 300 || res.status >= 400) {
      break;
    }

    const location = res.headers.get("location");
    await res.body?.cancel().catch(() => {});
    if (!location) {
      throw new ApiError(
        "BAD_GATEWAY",
        502,
        `GitHub returned redirect HTTP ${res.status} without a Location header.`,
      );
    }
    if (hop === MAX_GITHUB_REDIRECTS) {
      throw new ApiError(
        "BAD_GATEWAY",
        502,
        "Too many redirects when fetching skill files from GitHub.",
      );
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw new ApiError(
        "BAD_GATEWAY",
        502,
        "GitHub returned an invalid redirect URL.",
      );
    }
    // SECURITY: restrict redirect hops to HTTPS GitHub hosts so an unexpected
    // redirect cannot pivot to internal/private endpoints.
    if (nextUrl.protocol !== "https:" || !isAllowedGitHubHost(nextUrl.hostname)) {
      throw new ApiError(
        "BAD_GATEWAY",
        502,
        `Refused redirect to disallowed host: ${nextUrl.hostname || nextUrl.protocol}.`,
      );
    }
    currentUrl = nextUrl.href;
    res = null;
  }

  if (!res) {
    throw new ApiError(
      "BAD_GATEWAY",
      502,
      "Failed to receive a response from GitHub.",
    );
  }
  return res;
}

async function readBoundedBody(
  res: Response,
  maxBytes: number,
  limitMessage: string,
  allowEmptyBody = false,
): Promise<Buffer> {
  const contentLength = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new ApiError("BAD_REQUEST", 413, limitMessage);
  }

  const reader = res.body?.getReader();
  if (!reader) {
    if (allowEmptyBody) return Buffer.alloc(0);
    throw new ApiError("BAD_GATEWAY", 502, "GitHub returned an empty response body.");
  }

  const chunks: Uint8Array[] = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new ApiError("BAD_REQUEST", 413, limitMessage);
    }
    chunks.push(value);
  }

  return Buffer.concat(
    chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
  );
}

/**
 * Download a public GitHub repository tarball into memory (bounded by
 * `maxTarballBytes` and `timeoutMs`).
 */
export async function downloadGitHubTarball(
  ref: Pick<ParsedGitHubSkillRef, "owner" | "repo" | "ref">,
  opts: FetchGitHubSkillOptions = {},
): Promise<Buffer> {
  const { signal, timeoutMs } = createRequestSignal(opts);
  const maxTarballBytes = opts.maxTarballBytes ?? DEFAULT_MAX_TARBALL_BYTES;
  const tarballUrl = buildGitHubTarballUrl({ ...ref, packDir: "" });

  const res = await fetchGitHubChecked(tarballUrl, {
    signal,
    timeoutMs,
    accept: "application/gzip, application/octet-stream",
  });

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

  return readBoundedBody(
    res,
    maxTarballBytes,
    `GitHub archive exceeds ${Math.round(maxTarballBytes / 1024 / 1024)} MB limit.`,
  );
}

interface GitHubContentsEntry {
  type?: string;
  name?: string;
  path?: string;
  size?: number;
  download_url?: string | null;
}

function buildGitHubContentsUrl(
  ref: Pick<ParsedGitHubSkillRef, "owner" | "repo" | "ref">,
  dirPath: string,
): string {
  const encodedPath = dirPath
    .split("/")
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join("/");
  const base =
    `https://api.github.com/repos/`
    + `${encodeURIComponent(ref.owner)}/`
    + `${encodeURIComponent(ref.repo)}/contents/${encodedPath}`;
  return ref.ref && ref.ref !== "HEAD"
    ? `${base}?ref=${encodeURIComponent(ref.ref)}`
    : base;
}

/**
 * Fetch only the target `packDir` subfolder via GitHub Contents API + raw file
 * downloads, avoiding whole-repository tarball transfers for large monorepos.
 * Throws `GitHubApiFallbackError` on rate limit (403/429), 5xx, or deep trees
 * so `fetchGitHubSkillFolder` can fall back cleanly to `codeload` tarball.
 */
async function fetchGitHubSkillFolderViaApi(
  ref: ParsedGitHubSkillRef,
  opts: FetchGitHubSkillOptions = {},
): Promise<LocalSkillDirectoryRead> {
  const normalizedPackDir = ref.packDir.replace(/^\/+|\/+$/g, "");
  const packPrefix = `${normalizedPackDir}/`;
  const { signal, timeoutMs } = createRequestSignal(opts);

  const maxFiles = MAX_FILES_PER_SKILL();
  const maxFileBytes = MAX_FILE_BYTES();
  const maxTotalBytes = MAX_TOTAL_BYTES_PER_SKILL();

  const collector = createSkillImportCollector();
  const pendingDownloads: Array<{
    relPath: string;
    downloadUrl: string;
    accept: (content: Buffer) => ApiError | null;
  }> = [];
  let apiRequestCount = 0;
  let queuedHelperFiles = 0;
  let queuedHelperBytes = 0;

  async function walkDir(dirPath: string, depth: number): Promise<void> {
    if (depth > MAX_API_DIR_DEPTH || apiRequestCount >= MAX_API_DIR_REQUESTS) {
      throw new GitHubApiFallbackError("Directory tree exceeds Contents API budget.");
    }
    apiRequestCount++;

    const url = buildGitHubContentsUrl(ref, dirPath);
    const res = await fetchGitHubChecked(url, {
      signal,
      timeoutMs,
      accept: "application/vnd.github+json",
    });

    if (res.status === 403 || res.status === 429 || res.status >= 500) {
      await res.body?.cancel().catch(() => {});
      throw new GitHubApiFallbackError(`GitHub Contents API returned HTTP ${res.status}.`);
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      throw new ApiError(
        "NOT_FOUND",
        404,
        `GitHub repository, branch, or folder not found: ${ref.owner}/${ref.repo}/${normalizedPackDir} (${ref.ref}).`,
      );
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new GitHubApiFallbackError(`GitHub Contents API returned HTTP ${res.status}.`);
    }

    let entries: unknown;
    try {
      entries = await res.json();
    } catch {
      throw new GitHubApiFallbackError("GitHub Contents API returned invalid JSON.");
    }
    if (!Array.isArray(entries)) {
      throw new ApiError(
        "BAD_REQUEST",
        400,
        `GitHub path is not a directory: ${normalizedPackDir}`,
      );
    }

    for (const raw of entries as GitHubContentsEntry[]) {
      const fullPath = typeof raw.path === "string" ? raw.path.replace(/^\/+|\/+$/g, "") : "";
      if (!fullPath.startsWith(packPrefix)) continue;
      const relPath = fullPath.slice(packPrefix.length);
      if (!relPath) continue;

      if (raw.type === "symlink") {
        collector.addSymlink(relPath);
        continue;
      }

      if (raw.type === "dir") {
        if (noiseReason(relPath)) {
          collector.addSkipped(`${relPath}/`);
          continue;
        }
        await walkDir(fullPath, depth + 1);
        continue;
      }

      if (raw.type !== "file") continue;

      const declaredSize = typeof raw.size === "number" ? raw.size : undefined;
      const plan = collector.prepareFile(relPath, declaredSize);
      if (plan.kind === "fatal") throw plan.error;
      if (plan.kind !== "read") continue;

      if (relPath !== "SKILL.md") {
        queuedHelperFiles++;
        if (queuedHelperFiles > maxFiles) {
          throw new ApiError(
            "BAD_REQUEST",
            413,
            `Upload exceeds ${maxFiles} file limit.`,
          );
        }
        queuedHelperBytes += declaredSize ?? 0;
        if (queuedHelperBytes > maxTotalBytes) {
          throw new ApiError(
            "BAD_REQUEST",
            413,
            `Total size exceeds ${maxTotalBytes / 1024 / 1024} MB limit.`,
          );
        }
      }

      if (!raw.download_url) {
        throw new GitHubApiFallbackError(`Missing download_url for ${relPath}.`);
      }
      pendingDownloads.push({
        relPath,
        downloadUrl: raw.download_url,
        accept: plan.accept,
      });
    }
  }

  await walkDir(normalizedPackDir, 0);

  // Download admitted files with bounded concurrency.
  const downloaded = new Array<Buffer>(pendingDownloads.length);
  let nextIdx = 0;
  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIdx++;
      if (idx >= pendingDownloads.length) return;
      const item = pendingDownloads[idx];
      const res = await fetchGitHubChecked(item.downloadUrl, {
        signal,
        timeoutMs,
        accept: "application/octet-stream, text/plain, */*",
      });
      if (res.status === 403 || res.status === 429 || res.status >= 500) {
        await res.body?.cancel().catch(() => {});
        throw new GitHubApiFallbackError(`GitHub raw download returned HTTP ${res.status}.`);
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new ApiError(
          "BAD_GATEWAY",
          502,
          `GitHub returned HTTP ${res.status} when downloading ${item.relPath}.`,
        );
      }
      downloaded[idx] = await readBoundedBody(
        res,
        maxFileBytes,
        `File ${item.relPath} exceeds ${maxFileBytes / 1024} KB limit.`,
        true,
      );
    }
  }

  const workerCount = Math.min(RAW_DOWNLOAD_CONCURRENCY, pendingDownloads.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  for (let i = 0; i < pendingDownloads.length; i++) {
    const contentErr = pendingDownloads[i].accept(downloaded[i]);
    if (contentErr) throw contentErr;
  }

  return collector.finish();
}

/**
 * Fetch the requested skill folder from a public GitHub repository into memory.
 *
 * When `ref.packDir` targets a subfolder, fetches only that directory via the
 * GitHub Contents API + raw file URLs, falling back to a `codeload` tarball on
 * API rate limits (403/429) or transient API errors. Root-level repos download
 * the tarball directly in a single request.
 */
export async function fetchGitHubSkillFolder(
  ref: ParsedGitHubSkillRef,
  opts: FetchGitHubSkillOptions = {},
): Promise<LocalSkillDirectoryRead> {
  const normalizedPackDir = ref.packDir.replace(/^\/+|\/+$/g, "");
  if (normalizedPackDir) {
    try {
      return await fetchGitHubSkillFolderViaApi(
        { ...ref, packDir: normalizedPackDir },
        opts,
      );
    } catch (err) {
      if (!(err instanceof GitHubApiFallbackError)) {
        throw err;
      }
    }
  }

  const tarBuffer = await downloadGitHubTarball(ref, opts);
  return extractSkillFromTarball(tarBuffer, ref.packDir);
}
