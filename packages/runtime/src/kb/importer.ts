// Single Knowledge Base importer supporting Local Folder and GitHub URL (root must contain INDEX.md).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { NangoError, type KbDefinition } from "@nango/shared";
import {
  createTtlStagingStore,
  downloadGitHubBlobs,
  fetchGitHubTreeBlobs,
  nextUniqueAssetId,
  normalizeImportRelPath,
  slugifyAssetId,
  writeStagedDirAtomic,
} from "../workspace/import-helpers.js";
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
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILES_PER_KB = 500;
const stagingStore = createTtlStagingStore<StagedKb>();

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
  const id = slugifyAssetId(name || hintName, "kb");
  const version = resolveSkillVersion(meta) ?? "1.0.0";
  return { id, name, version, source, files: normalized };
}

function writeStagedKb(
  rootDir: string,
  kb: StagedKb,
  targetId: string,
  renameSuffix?: string,
): void {
  writeStagedDirAtomic({
    rootDir,
    subdir: "kb",
    targetId,
    files: kb.files,
    sourceFilename: KB_SOURCE_FILENAME,
    source: kb.source,
    primaryFilename: "INDEX.md",
    renameSuffix,
  });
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
    return {
      imported: null,
      conflict: {
        id: staged.id,
        name: staged.name,
        existingVersion: existing?.version,
        incomingVersion: staged.version,
      },
      stagingId: stagingStore.put(staged),
    };
  }

  if (exists && resolution === "rename") {
    const next = nextUniqueAssetId(rootDir, "kb", staged.id);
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
  return commitStagedKb(rootDir, stagingStore.take(stagingId), existingKbs, resolution);
}

export function stageLocalKbFiles(files: KbUploadFile[]): StagedKb {
  if (!Array.isArray(files) || files.length === 0) {
    throw new NangoError("INVALID_STATE", "No files provided");
  }
  const normalized: Array<{ path: string; content: Buffer }> = [];
  let hint = "imported-kb";
  for (const f of files) {
    const rel = normalizeImportRelPath(f.path);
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

function parseKbGitHubUrl(rawUrl: string): {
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
  const target = parseKbGitHubUrl(rawUrl);
  const userAgent = "Nango-KB-Importer";
  const { branch, prefix, blobs } = await fetchGitHubTreeBlobs(target, {
    userAgent,
    maxFileBytes: MAX_FILE_BYTES,
    fetchImpl,
  });

  if (!blobs.some((b) => (prefix ? b.path.slice(prefix.length) : b.path) === "INDEX.md")) {
    throw new NangoError("INVALID_STATE", "Target GitHub folder must contain INDEX.md at its root");
  }
  if (blobs.length > MAX_FILES_PER_KB) {
    throw new NangoError("INVALID_STATE", `Target GitHub folder exceeds ${MAX_FILES_PER_KB} files`);
  }

  const downloaded = await downloadGitHubBlobs(target, branch, prefix, blobs, {
    userAgent,
    fetchImpl,
  });

  const hint = target.subpath.split("/").filter(Boolean).pop() ?? target.repo;
  return buildStagedKb(downloaded, hint, {
    type: "github",
    origin: rawUrl.trim(),
    updatedAt: new Date().toISOString(),
  });
}
