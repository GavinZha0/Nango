// Shared staging, path normalization, atomic extraction, and GitHub download helpers for KB & Skill importers.
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isWithinRoot } from "@nango/kernel";
import { NangoError, createId } from "@nango/shared";

export const SAFE_IMPORT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
export const IGNORED_IMPORT_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".DS_Store",
]);
export const STAGING_TTL_MS = 5 * 60 * 1000;
export const GITHUB_FETCH_TIMEOUT_MS = 15_000;

export interface GitHubTreeBlob {
  path: string;
  type: string;
  size?: number;
}

export interface TtlStagingStore<T> {
  put(value: T): string;
  take(stagingId: string): T;
}

export function createTtlStagingStore<T>(ttlMs = STAGING_TTL_MS): TtlStagingStore<T> {
  const store = new Map<string, { value: T; createdAt: number }>();
  const prune = () => {
    const cutoff = Date.now() - ttlMs;
    for (const [k, v] of store) {
      if (v.createdAt < cutoff) store.delete(k);
    }
  };
  return {
    put(value: T): string {
      prune();
      const id = createId();
      store.set(id, { value, createdAt: Date.now() });
      return id;
    },
    take(stagingId: string): T {
      prune();
      const entry = store.get(stagingId);
      if (!entry) {
        throw new NangoError("NOT_FOUND", "Import session expired. Please retry the import.");
      }
      store.delete(stagingId);
      return entry.value;
    },
  };
}

export function normalizeImportRelPath(raw: string): string | null {
  const clean = raw.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!clean || isAbsolute(raw)) return null;
  const parts = clean.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || IGNORED_IMPORT_SEGMENTS.has(p))) {
    return null;
  }
  return parts.join("/");
}

export function slugifyAssetId(raw: string, fallbackPrefix: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  return SAFE_IMPORT_ID.test(slug) ? slug : `${fallbackPrefix}-${createId().slice(0, 8)}`;
}

export function renameFrontmatterName(rawMd: string, suffix: string): string {
  if (/^---\r?\n[\s\S]*?^name:\s*/m.test(rawMd)) {
    return rawMd.replace(
      /^(---\r?\n[\s\S]*?^name:\s*)(['"]?)(.+?)\2(\s*$)/m,
      (_m, pre, q, val, post) => `${pre}${q}${String(val).trim()}${suffix}${q}${post}`,
    );
  }
  return rawMd;
}

export function nextUniqueAssetId(
  rootDir: string,
  subdir: "kb" | "skills",
  baseId: string,
): { id: string; suffix: string } {
  for (let i = 2; i < 100; i++) {
    const suffix = `-${i}`;
    const candidate = `${baseId.slice(0, 58)}${suffix}`;
    if (!existsSync(join(rootDir, subdir, candidate))) return { id: candidate, suffix };
  }
  const suffix = `-${createId().slice(0, 6)}`;
  return { id: `${baseId.slice(0, 54)}${suffix}`, suffix };
}

export function writeStagedDirAtomic(opts: {
  rootDir: string;
  subdir: "kb" | "skills";
  targetId: string;
  files: ReadonlyArray<{ path: string; content: Buffer }>;
  sourceFilename: string;
  source: unknown;
  primaryFilename: "INDEX.md" | "SKILL.md";
  renameSuffix?: string;
}): void {
  const {
    rootDir,
    subdir,
    targetId,
    files,
    sourceFilename,
    source,
    primaryFilename,
    renameSuffix,
  } = opts;
  const label = subdir === "kb" ? "knowledge base" : "skill";
  if (!SAFE_IMPORT_ID.test(targetId)) {
    throw new NangoError("INVALID_STATE", `Invalid ${label} id: '${targetId}'`);
  }
  const parentRoot = resolve(rootDir, subdir);
  const targetDir = resolve(parentRoot, targetId);
  const tmpDir = resolve(parentRoot, `.staging-${targetId}-${process.pid}-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true });

  try {
    for (const file of files) {
      const clean = normalizeImportRelPath(file.path);
      if (!clean || clean === sourceFilename) continue;
      const dest = resolve(tmpDir, clean);
      // SECURITY: Ensure every extracted file stays strictly inside staging dir.
      if (!isWithinRoot(tmpDir, dest)) {
        throw new NangoError("POLICY_DENIED", `Path escapes ${label} directory: '${file.path}'`);
      }
      mkdirSync(dirname(dest), { recursive: true });
      if (renameSuffix && clean === primaryFilename) {
        const updated = renameFrontmatterName(file.content.toString("utf8"), renameSuffix);
        writeFileSync(dest, updated, "utf8");
      } else {
        writeFileSync(dest, file.content);
      }
    }
    writeFileSync(join(tmpDir, sourceFilename), JSON.stringify(source, null, 2) + "\n", "utf8");
    if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true });
    renameSync(tmpDir, targetDir);
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

export async function fetchGitHubTreeBlobs(
  target: { owner: string; repo: string; branch?: string; subpath: string },
  opts: { userAgent: string; maxFileBytes: number; fetchImpl?: typeof fetch },
): Promise<{ branch: string; prefix: string; blobs: GitHubTreeBlob[] }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const headers = { Accept: "application/vnd.github+json", "User-Agent": opts.userAgent };

  let branch = target.branch;
  if (!branch) {
    const repoRes = await fetchImpl(`https://api.github.com/repos/${target.owner}/${target.repo}`, {
      headers,
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
    });
    if (!repoRes.ok) {
      throw new NangoError(
        "INVALID_STATE",
        `Failed to fetch GitHub repository (${repoRes.status})`,
      );
    }
    const repoJson = (await repoRes.json()) as { default_branch?: string };
    branch = repoJson.default_branch || "main";
  }

  const treeRes = await fetchImpl(
    `https://api.github.com/repos/${target.owner}/${target.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { headers, signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS) },
  );
  if (!treeRes.ok) {
    throw new NangoError(
      "INVALID_STATE",
      `Failed to list GitHub repository tree (${treeRes.status})`,
    );
  }
  const treeJson = (await treeRes.json()) as { tree?: GitHubTreeBlob[] };
  const prefix = target.subpath ? `${target.subpath.replace(/^\/+|\/+$/g, "")}/` : "";
  const blobs = (treeJson.tree ?? []).filter((item) => {
    if (item.type !== "blob") return false;
    if (prefix && !item.path.startsWith(prefix)) return false;
    if ((item.size ?? 0) > opts.maxFileBytes) return false;
    const rel = prefix ? item.path.slice(prefix.length) : item.path;
    return normalizeImportRelPath(rel) !== null;
  });

  return { branch, prefix, blobs };
}

export async function downloadGitHubBlobs(
  target: { owner: string; repo: string },
  branch: string,
  prefix: string,
  blobs: readonly GitHubTreeBlob[],
  opts: { userAgent: string; fetchImpl?: typeof fetch },
): Promise<Array<{ path: string; content: Buffer }>> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const downloaded: Array<{ path: string; content: Buffer }> = [];
  // Fetch in bounded batches of 8 to stay polite to raw.githubusercontent.com.
  for (let i = 0; i < blobs.length; i += 8) {
    const batch = blobs.slice(i, i + 8);
    const results = await Promise.all(
      batch.map(async (b) => {
        const rawEndpoint = `https://raw.githubusercontent.com/${target.owner}/${target.repo}/${encodeURIComponent(branch)}/${b.path
          .split("/")
          .map(encodeURIComponent)
          .join("/")}`;
        const res = await fetchImpl(rawEndpoint, {
          headers: { "User-Agent": opts.userAgent },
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
  return downloaded;
}
