// Single Knowledge Base importer supporting Local Folder and GitHub URL (root must contain INDEX.md).
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { NangoError, createId, type KbDefinition } from "@nango/shared";
import { parseMarkdownFrontmatter, resolveSkillVersion } from "../workspace/loader.js";

export type KbConflictResolution = "ask" | "overwrite" | "rename";

export interface KbUploadFile {
  path: string;
  content: string;
  encoding?: "utf8" | "base64";
}

export interface StagedKb {
  id: string;
  name: string;
  version: string;
  source: { type: "local" | "github"; origin: string; updatedAt: string };
  files: Array<{ path: string; content: Buffer }>;
}

export interface KbImportResult {
  imported: { id: string; name: string; fileCount: number } | null;
  conflict?: {
    id: string;
    name: string;
    existingVersion?: string;
    incomingVersion?: string;
  };
  stagingId?: string;
}

const KB_SOURCE_FILENAME = ".nango-source.json";
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILES_PER_KB = 500;
const STAGING_TTL_MS = 5 * 60 * 1000;
const GITHUB_FETCH_TIMEOUT_MS = 15_000;
const IGNORED_SEGMENTS = new Set([".git", "node_modules", "__pycache__", ".DS_Store"]);

const stagingStore = new Map<string, { kb: StagedKb; createdAt: number }>();

function pruneStaging(): void {
  const cutoff = Date.now() - STAGING_TTL_MS;
  for (const [k, v] of stagingStore) {
    if (v.createdAt < cutoff) stagingStore.delete(k);
  }
}

function normalizeRelPath(raw: string): string | null {
  const clean = raw.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!clean) return null;
  const segs = clean.split("/");
  if (segs.some((s) => !s || s === "." || s === ".." || IGNORED_SEGMENTS.has(s))) return null;
  return clean;
}

function slugifyKbId(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  return SAFE_ID.test(slug) ? slug : `kb-${createId().slice(0, 8)}`;
}

function renameFrontmatterName(rawMd: string, suffix: string): string {
  if (/^---\r?\n[\s\S]*?^name:\s*/m.test(rawMd)) {
    return rawMd.replace(
      /^(---\r?\n[\s\S]*?^name:\s*)(['"]?)(.+?)\2(\s*$)/m,
      (_m, pre, q, val, post) => {
        return `${pre}${q}${String(val).trim()}${suffix}${q}${post}`;
      },
    );
  }
  return rawMd;
}

function buildStagedKb(
  files: Array<{ path: string; content: Buffer }>,
  hintName: string,
  source: StagedKb["source"],
): StagedKb {
  if (files.length === 0) {
    throw new NangoError("INVALID_STATE", "No valid files found to import");
  }
  if (files.length > MAX_FILES_PER_KB) {
    throw new NangoError("INVALID_STATE", `Knowledge base exceeds ${MAX_FILES_PER_KB} file limit`);
  }

  // Strip a single common top-level wrapper folder (from browser webkitdirectory upload).
  let normalized = files;
  const hasRootIndex = files.some((f) => f.path === "INDEX.md");
  if (!hasRootIndex) {
    const topSegments = new Set(files.map((f) => f.path.split("/")[0]!));
    if (topSegments.size === 1) {
      const prefix = `${[...topSegments][0]!}/`;
      const stripped = files
        .filter((f) => f.path.startsWith(prefix))
        .map((f) => ({ path: f.path.slice(prefix.length), content: f.content }))
        .filter((f) => f.path.length > 0);
      if (stripped.some((f) => f.path === "INDEX.md")) {
        normalized = stripped;
        hintName = [...topSegments][0]!;
      }
    }
  }

  const indexEntry = normalized.find((f) => f.path === "INDEX.md");
  if (!indexEntry) {
    throw new NangoError(
      "INVALID_STATE",
      "Root folder must contain INDEX.md to import a knowledge base",
    );
  }

  const { meta } = parseMarkdownFrontmatter(indexEntry.content.toString("utf8"));
  const name = typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : hintName;
  const id = slugifyKbId(name || hintName);
  const version = resolveSkillVersion(meta) ?? "1.0.0";
  return { id, name, version, source, files: normalized };
}

function nextUniqueKbId(rootDir: string, baseId: string): { id: string; suffix: string } {
  for (let i = 2; i < 100; i++) {
    const suffix = `-${i}`;
    const candidate = `${baseId.slice(0, 58)}${suffix}`;
    if (!existsSync(join(rootDir, "kb", candidate))) return { id: candidate, suffix };
  }
  const suffix = `-${createId().slice(0, 6)}`;
  return { id: `${baseId.slice(0, 54)}${suffix}`, suffix };
}

function writeStagedKb(
  rootDir: string,
  kb: StagedKb,
  targetId: string,
  renameSuffix?: string,
): void {
  if (!SAFE_ID.test(targetId)) {
    throw new NangoError("INVALID_STATE", `Invalid knowledge base id: '${targetId}'`);
  }
  const kbRoot = resolve(rootDir, "kb");
  const kbDir = resolve(kbRoot, targetId);
  const tmpDir = resolve(kbRoot, `.staging-${targetId}-${process.pid}-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true });

  try {
    for (const file of kb.files) {
      const clean = normalizeRelPath(file.path);
      if (!clean || clean === KB_SOURCE_FILENAME) continue;
      const dest = resolve(tmpDir, clean);
      // SECURITY: Ensure every extracted file stays strictly inside staging dir.
      if (dest !== tmpDir && !dest.startsWith(tmpDir + sep)) {
        throw new NangoError("POLICY_DENIED", `Path escapes KB directory: '${file.path}'`);
      }
      mkdirSync(dirname(dest), { recursive: true });
      if (renameSuffix && clean === "INDEX.md") {
        const updated = renameFrontmatterName(file.content.toString("utf8"), renameSuffix);
        writeFileSync(dest, updated, "utf8");
      } else {
        writeFileSync(dest, file.content);
      }
    }
    writeFileSync(
      join(tmpDir, KB_SOURCE_FILENAME),
      JSON.stringify(kb.source, null, 2) + "\n",
      "utf8",
    );
    if (existsSync(kbDir)) rmSync(kbDir, { recursive: true, force: true });
    renameSync(tmpDir, kbDir);
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

export function commitStagedKb(
  rootDir: string,
  staged: StagedKb,
  existingKbs: ReadonlyMap<string, KbDefinition>,
  resolution: KbConflictResolution,
): KbImportResult {
  const existing = existingKbs.get(staged.id);
  const exists = Boolean(existing) || existsSync(join(rootDir, "kb", staged.id));

  if (exists && resolution === "ask") {
    pruneStaging();
    const stagingId = createId();
    stagingStore.set(stagingId, { kb: staged, createdAt: Date.now() });
    return {
      imported: null,
      conflict: {
        id: staged.id,
        name: staged.name,
        existingVersion: existing?.version,
        incomingVersion: staged.version,
      },
      stagingId,
    };
  }

  if (exists && resolution === "rename") {
    const next = nextUniqueKbId(rootDir, staged.id);
    writeStagedKb(rootDir, staged, next.id, next.suffix);
    return {
      imported: {
        id: next.id,
        name: `${staged.name}${next.suffix}`,
        fileCount: staged.files.length,
      },
    };
  }

  writeStagedKb(rootDir, staged, staged.id);
  return { imported: { id: staged.id, name: staged.name, fileCount: staged.files.length } };
}

export function commitKbByStagingId(
  rootDir: string,
  stagingId: string,
  existingKbs: ReadonlyMap<string, KbDefinition>,
  resolution: Exclude<KbConflictResolution, "ask">,
): KbImportResult {
  pruneStaging();
  const entry = stagingStore.get(stagingId);
  if (!entry) {
    throw new NangoError("NOT_FOUND", "Import session expired. Please retry the import.");
  }
  stagingStore.delete(stagingId);
  return commitStagedKb(rootDir, entry.kb, existingKbs, resolution);
}

export function stageLocalKbFiles(files: KbUploadFile[]): StagedKb {
  if (!Array.isArray(files) || files.length === 0) {
    throw new NangoError("INVALID_STATE", "No files provided");
  }
  const normalized: Array<{ path: string; content: Buffer }> = [];
  let hint = "imported-kb";
  for (const f of files) {
    const rel = normalizeRelPath(f.path);
    if (!rel) continue;
    const buf = Buffer.from(f.content, f.encoding === "base64" ? "base64" : "utf8");
    if (buf.byteLength > MAX_FILE_BYTES) {
      throw new NangoError("INVALID_STATE", `File '${rel}' exceeds 10 MB limit`);
    }
    if (hint === "imported-kb" && rel.includes("/")) hint = rel.split("/")[0]!;
    normalized.push({ path: rel, content: buf });
  }
  return buildStagedKb(normalized, hint, {
    type: "local",
    origin: hint,
    updatedAt: new Date().toISOString(),
  });
}

function parseGitHubUrl(rawUrl: string): {
  owner: string;
  repo: string;
  branch?: string;
  subpath: string;
} {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new NangoError("INVALID_STATE", "Invalid GitHub URL");
  }
  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") {
    throw new NangoError("INVALID_STATE", "Only github.com URLs are supported");
  }
  const parts = url.pathname
    .replace(/\.git$/, "")
    .split("/")
    .filter(Boolean);
  if (parts.length < 2) {
    throw new NangoError("INVALID_STATE", "GitHub URL must include owner and repository");
  }
  const owner = parts[0]!;
  const repo = parts[1]!;
  if (parts[2] === "tree" && parts.length >= 4) {
    return { owner, repo, branch: parts[3], subpath: parts.slice(4).join("/") };
  }
  return { owner, repo, subpath: "" };
}

export async function stageGitHubKbUrl(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<StagedKb> {
  const target = parseGitHubUrl(rawUrl);
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "Nango-KB-Importer" };

  let branch = target.branch;
  if (!branch) {
    const repoRes = await fetchImpl(`https://api.github.com/repos/${target.owner}/${target.repo}`, {
      headers,
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
    });
    if (!repoRes.ok) {
      throw new NangoError("INVALID_STATE", `GitHub repository lookup failed (${repoRes.status})`);
    }
    const repoJson = (await repoRes.json()) as { default_branch?: string };
    branch = repoJson.default_branch ?? "main";
  }

  const treeRes = await fetchImpl(
    `https://api.github.com/repos/${target.owner}/${target.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { headers, signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS) },
  );
  if (!treeRes.ok) {
    throw new NangoError("INVALID_STATE", `GitHub tree fetch failed (${treeRes.status})`);
  }
  const treeJson = (await treeRes.json()) as {
    tree?: Array<{ path: string; type: string; size?: number }>;
  };
  const prefix = target.subpath ? `${target.subpath.replace(/^\/+|\/+$/g, "")}/` : "";
  const blobs = (treeJson.tree ?? []).filter((item) => {
    if (item.type !== "blob") return false;
    if (prefix && !item.path.startsWith(prefix)) return false;
    const rel = prefix ? item.path.slice(prefix.length) : item.path;
    return Boolean(normalizeRelPath(rel)) && (item.size ?? 0) <= MAX_FILE_BYTES;
  });

  if (!blobs.some((b) => (prefix ? b.path.slice(prefix.length) : b.path) === "INDEX.md")) {
    throw new NangoError("INVALID_STATE", "Target GitHub folder must contain INDEX.md at its root");
  }
  if (blobs.length > MAX_FILES_PER_KB) {
    throw new NangoError("INVALID_STATE", `Target GitHub folder exceeds ${MAX_FILES_PER_KB} files`);
  }

  const downloaded: Array<{ path: string; content: Buffer }> = [];
  for (let i = 0; i < blobs.length; i += 8) {
    const batch = blobs.slice(i, i + 8);
    const results = await Promise.all(
      batch.map(async (b) => {
        const rawEndpoint = `https://raw.githubusercontent.com/${target.owner}/${target.repo}/${encodeURIComponent(branch!)}/${b.path
          .split("/")
          .map(encodeURIComponent)
          .join("/")}`;
        const res = await fetchImpl(rawEndpoint, {
          headers: { "User-Agent": headers["User-Agent"] },
          signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
        });
        if (!res.ok) {
          throw new NangoError("INVALID_STATE", `Failed to download ${b.path} (${res.status})`);
        }
        const rel = prefix ? b.path.slice(prefix.length) : b.path;
        return { path: rel, content: Buffer.from(await res.arrayBuffer()) };
      }),
    );
    downloaded.push(...results);
  }

  const hint = target.subpath.split("/").filter(Boolean).pop() ?? target.repo;
  return buildStagedKb(downloaded, hint, {
    type: "github",
    origin: rawUrl.trim(),
    updatedAt: new Date().toISOString(),
  });
}
