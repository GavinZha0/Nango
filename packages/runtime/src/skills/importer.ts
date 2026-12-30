// Skill importer supporting Local Folder, GitHub URL (no local git), and isolated `npx skills add`.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { buildSafeChildEnv } from "@nango/kernel";
import {
  NangoError,
  SkillDefinitionSchema,
  type SkillDefinition,
  type SkillSource,
} from "@nango/shared";
import {
  IGNORED_IMPORT_SEGMENTS,
  createTtlStagingStore,
  downloadGitHubBlobs,
  fetchGitHubTreeBlobs,
  nextUniqueAssetId,
  normalizeImportRelPath,
  slugifyAssetId,
  writeStagedDirAtomic,
} from "../workspace/import-helpers.js";
import { parseMarkdownFrontmatter, resolveSkillVersion } from "../workspace/loader.js";

export type ConflictResolution = "ask" | "overwrite" | "skip" | "rename";

export interface LocalUploadFile {
  path: string;
  content: string;
  encoding?: "utf8" | "base64";
}

export interface StagedSkillFile {
  path: string;
  content: Buffer;
}

export interface StagedSkill {
  id: string;
  name: string;
  version: string;
  source: SkillSource;
  files: StagedSkillFile[];
}

export interface SkillImportConflict {
  id: string;
  name: string;
  existingVersion?: string;
  incomingVersion?: string;
}

export interface SkillImportResult {
  imported: Array<{ id: string; name: string; fileCount: number }>;
  skipped: string[];
  conflicts: SkillImportConflict[];
  stagingId?: string;
}

export const SKILL_SOURCE_FILENAME = ".nango-source.json";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES_PER_SKILL = 300;
const NPX_TIMEOUT_MS = 90_000;
const NPX_EXTRA_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS"];

function buildSafeNpxEnv(tempDir: string): Record<string, string> {
  return buildSafeChildEnv({
    extraKeys: NPX_EXTRA_ENV_KEYS,
    overrides: { CI: "1", HOME: tempDir, USERPROFILE: tempDir },
  });
}

const stagingStore = createTtlStagingStore<StagedSkill[]>();

function parseStagedSkill(
  folderHint: string,
  files: StagedSkillFile[],
  source: SkillSource,
): StagedSkill {
  const skillMdFile = files.find((f) => f.path === "SKILL.md");
  if (!skillMdFile) {
    throw new NangoError("INVALID_STATE", `Skill folder '${folderHint}' is missing SKILL.md`);
  }
  const rawMd = skillMdFile.content.toString("utf8");
  const { meta, body } = parseMarkdownFrontmatter(rawMd);
  const name =
    typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : folderHint || "skill";
  const id = slugifyAssetId(
    typeof meta.id === "string" && meta.id.trim() ? meta.id : name,
    "skill",
  );
  const version = resolveSkillVersion(meta) ?? "1.0.0";
  SkillDefinitionSchema.parse({
    ...meta,
    id,
    name,
    version,
    body,
    dirPath: id,
    files: [],
  });
  return { id, name, version, source, files };
}

function groupFilesIntoSkills(
  entries: Array<{ path: string; content: Buffer }>,
  source: SkillSource,
): StagedSkill[] {
  // Locate every SKILL.md and group sibling/descendant files under its parent directory.
  const skillRoots: string[] = [];
  for (const e of entries) {
    if (e.path === "SKILL.md") {
      skillRoots.push("");
    } else if (e.path.endsWith("/SKILL.md")) {
      skillRoots.push(e.path.slice(0, -"/SKILL.md".length));
    }
  }
  if (skillRoots.length === 0) {
    throw new NangoError("INVALID_STATE", "No SKILL.md found in imported source");
  }
  // Sort deepest-first so nested files attach to their closest enclosing SKILL.md.
  const sortedRoots = [...new Set(skillRoots)].sort((a, b) => b.length - a.length);
  const buckets = new Map<string, StagedSkillFile[]>();
  for (const r of sortedRoots) buckets.set(r, []);

  for (const e of entries) {
    for (const root of sortedRoots) {
      if (root === "") {
        buckets.get("")!.push({ path: e.path, content: e.content });
        break;
      }
      if (e.path.startsWith(`${root}/`)) {
        buckets.get(root)!.push({ path: e.path.slice(root.length + 1), content: e.content });
        break;
      }
    }
  }

  const out: StagedSkill[] = [];
  for (const [root, files] of buckets) {
    if (files.length > MAX_FILES_PER_SKILL) {
      throw new NangoError(
        "INVALID_STATE",
        `Skill '${root || "root"}' exceeds ${MAX_FILES_PER_SKILL} file limit`,
      );
    }
    const hint = root.split("/").filter(Boolean).pop() ?? "imported-skill";
    out.push(parseStagedSkill(hint, files, source));
  }
  return out;
}

function writeStagedSkill(
  rootDir: string,
  skill: StagedSkill,
  targetId: string,
  renameSuffix?: string,
): void {
  writeStagedDirAtomic({
    rootDir,
    subdir: "skills",
    targetId,
    files: skill.files,
    sourceFilename: SKILL_SOURCE_FILENAME,
    source: skill.source,
    primaryFilename: "SKILL.md",
    renameSuffix,
  });
}

export function commitStagedSkills(
  rootDir: string,
  staged: StagedSkill[],
  existingSkills: ReadonlyMap<string, SkillDefinition>,
  resolution: ConflictResolution,
): SkillImportResult {
  const conflicts: SkillImportConflict[] = [];
  for (const s of staged) {
    const existing = existingSkills.get(s.id);
    if (existing) {
      conflicts.push({
        id: s.id,
        name: s.name,
        existingVersion: existing.version,
        incomingVersion: s.version,
      });
    }
  }

  if (conflicts.length > 0 && resolution === "ask") {
    return { imported: [], skipped: [], conflicts, stagingId: stagingStore.put(staged) };
  }

  const imported: SkillImportResult["imported"] = [];
  const skipped: string[] = [];

  for (const s of staged) {
    const exists = existingSkills.has(s.id) || existsSync(join(rootDir, "skills", s.id));
    if (exists) {
      if (resolution === "skip") {
        skipped.push(s.id);
        continue;
      }
      if (resolution === "rename") {
        const next = nextUniqueAssetId(rootDir, "skills", s.id);
        writeStagedSkill(rootDir, s, next.id, next.suffix);
        imported.push({ id: next.id, name: `${s.name}${next.suffix}`, fileCount: s.files.length });
      } else {
        writeStagedSkill(rootDir, s, s.id);
        imported.push({ id: s.id, name: s.name, fileCount: s.files.length });
      }
    } else {
      writeStagedSkill(rootDir, s, s.id);
      imported.push({ id: s.id, name: s.name, fileCount: s.files.length });
    }
  }

  return { imported, skipped, conflicts: [] };
}

export function commitByStagingId(
  rootDir: string,
  stagingId: string,
  existingSkills: ReadonlyMap<string, SkillDefinition>,
  resolution: Exclude<ConflictResolution, "ask">,
): SkillImportResult {
  return commitStagedSkills(rootDir, stagingStore.take(stagingId), existingSkills, resolution);
}

// 1. Local Folder Import
export function stageLocalFiles(files: LocalUploadFile[]): StagedSkill[] {
  if (!Array.isArray(files) || files.length === 0) {
    throw new NangoError("INVALID_STATE", "No files provided");
  }
  const normalized: Array<{ path: string; content: Buffer }> = [];
  let rootOrigin = "local-folder";

  for (const f of files) {
    const rel = normalizeImportRelPath(f.path);
    if (!rel) continue;
    const buf = Buffer.from(f.content, f.encoding === "base64" ? "base64" : "utf8");
    if (buf.byteLength > MAX_FILE_BYTES) {
      throw new NangoError("INVALID_STATE", `File '${rel}' exceeds 2 MB limit`);
    }
    if (rootOrigin === "local-folder" && rel.includes("/")) {
      rootOrigin = rel.split("/")[0]!;
    }
    normalized.push({ path: rel, content: buf });
  }

  const source: SkillSource = {
    type: "local",
    origin: rootOrigin,
    updatedAt: new Date().toISOString(),
  };
  return groupFilesIntoSkills(normalized, source);
}

// 4. MCP Server Skill Import (after SkillsClient SHA-256 & frontmatter verification)
export function stageMcpSkillFiles(
  serverId: string,
  skillUri: string,
  files: Array<{ path: string; content: Buffer }>,
): StagedSkill[] {
  const source: SkillSource = {
    type: "mcp",
    origin: `${serverId}:${skillUri}`,
    updatedAt: new Date().toISOString(),
  };
  return groupFilesIntoSkills(files, source);
}

// 2. GitHub URL Import (REST Git Trees + Raw download — no local git required)
export interface ParsedGitHubTarget {
  owner: string;
  repo: string;
  branch?: string;
  subpath: string;
}

export function parseGitHubUrl(raw: string): ParsedGitHubTarget {
  const trimmed = raw.trim().replace(/\.git$/, "");
  // Shorthand: owner/repo or owner/repo/path/to/skill
  if (!/^https?:\/\//i.test(trimmed)) {
    const parts = trimmed.split("/").filter(Boolean);
    if (parts.length < 2) {
      throw new NangoError("INVALID_STATE", "Invalid GitHub URL or repo");
    }
    return {
      owner: parts[0]!,
      repo: parts[1]!,
      subpath: parts.slice(2).join("/"),
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new NangoError("INVALID_STATE", "Invalid GitHub URL");
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") {
    throw new NangoError("INVALID_STATE", "Only https://github.com URLs are supported");
  }
  const segs = parsed.pathname.split("/").filter(Boolean);
  if (segs.length < 2) {
    throw new NangoError("INVALID_STATE", "GitHub URL must include owner and repository");
  }
  const owner = segs[0]!;
  const repo = segs[1]!;
  if (segs[2] === "tree" && segs.length >= 4) {
    return { owner, repo, branch: segs[3], subpath: segs.slice(4).join("/") };
  }
  if (segs[2] === "blob" && segs.length >= 4) {
    const fileParts = segs.slice(4);
    if (fileParts[fileParts.length - 1] === "SKILL.md") fileParts.pop();
    return { owner, repo, branch: segs[3], subpath: fileParts.join("/") };
  }
  return { owner, repo, subpath: segs.slice(2).join("/") };
}

export async function stageGitHubUrl(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<StagedSkill[]> {
  const target = parseGitHubUrl(rawUrl);
  const userAgent = "Nango-Skill-Importer";
  const { branch, prefix, blobs } = await fetchGitHubTreeBlobs(target, {
    userAgent,
    maxFileBytes: MAX_FILE_BYTES,
    fetchImpl,
  });

  // Narrow to only files belonging to folders that contain a SKILL.md
  const skillDirs = new Set<string>();
  for (const b of blobs) {
    if (b.path === "SKILL.md") skillDirs.add("");
    else if (b.path.endsWith("/SKILL.md")) skillDirs.add(b.path.slice(0, -"/SKILL.md".length));
  }
  if (skillDirs.size === 0) {
    throw new NangoError("INVALID_STATE", "No SKILL.md found at that GitHub location");
  }

  const relevantBlobs = blobs.filter((b) => {
    for (const dir of skillDirs) {
      if (dir === "" || b.path.startsWith(`${dir}/`)) return true;
    }
    return false;
  });
  if (relevantBlobs.length > MAX_FILES_PER_SKILL * skillDirs.size) {
    throw new NangoError("INVALID_STATE", "Too many files in target GitHub path");
  }

  const downloaded = await downloadGitHubBlobs(target, branch, prefix, relevantBlobs, {
    userAgent,
    fetchImpl,
  });

  const source: SkillSource = {
    type: "github",
    origin: rawUrl.trim(),
    updatedAt: new Date().toISOString(),
  };
  return groupFilesIntoSkills(downloaded, source);
}

// 3. Isolated `npx skills add` Import
const FORBIDDEN_SHELL_CHARS = /[;&|`$><%^!\r\n]/;

export function parseNpxSkillsArgs(rawCommand: string): string[] {
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    throw new NangoError("INVALID_STATE", "Enter an `npx skills add ...` command");
  }
  if (FORBIDDEN_SHELL_CHARS.test(trimmed)) {
    throw new NangoError("POLICY_DENIED", "Shell metacharacters are not allowed in npx command");
  }
  const tokens =
    trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((t) => t.replace(/^['"]|['"]$/g, "")) ??
    [];
  if (tokens.length === 0) {
    throw new NangoError("INVALID_STATE", "Invalid npx command");
  }
  // Accept full `npx skills add <args>` or shorthand `<owner/repo> [--skill ...]`
  let rest = tokens;
  if (rest[0] === "npx") rest = rest.slice(1);
  if (rest[0] === "-y" || rest[0] === "--yes") rest = rest.slice(1);
  if (rest[0] === "skills") rest = rest.slice(1);
  if (rest[0] === "add") rest = rest.slice(1);
  if (rest.length === 0) {
    throw new NangoError(
      "INVALID_STATE",
      "Specify a skill package (e.g. vercel-labs/agent-skills)",
    );
  }
  return rest;
}

function walkSkillFiles(
  dir: string,
  base: string,
  out: Array<{ path: string; content: Buffer }>,
): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_IMPORT_SEGMENTS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSkillFiles(full, base, out);
    } else if (entry.isFile()) {
      const size = statSync(full).size;
      if (size > MAX_FILE_BYTES) continue;
      const rel = relative(base, full).replace(/\\/g, "/");
      const clean = normalizeImportRelPath(rel);
      if (clean) out.push({ path: clean, content: readFileSync(full) });
    }
  }
}

export async function stageNpxSkillsAdd(rawCommand: string): Promise<StagedSkill[]> {
  const extraArgs = parseNpxSkillsArgs(rawCommand);
  const fullArgs = ["-y", "skills", "add", ...extraArgs];
  if (!extraArgs.includes("-y") && !extraArgs.includes("--yes")) {
    fullArgs.push("-y");
  }

  const tempDir = mkdtempSync(join(tmpdir(), "nango-npx-skill-"));
  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const isWin = process.platform === "win32";
      // QUIRK: Node >= 20.12 throws EINVAL when spawning .cmd without shell on Windows (CVE-2024-27980).
      // Invoke bundled npx-cli.js directly via node.exe to avoid cmd.exe altogether.
      const winNpxCli = isWin
        ? join(dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js")
        : "";
      const useDirectNode = isWin && existsSync(winNpxCli);
      const bin = useDirectNode ? process.execPath : isWin ? "npx.cmd" : "npx";
      const spawnArgs = useDirectNode ? [winNpxCli, ...fullArgs] : fullArgs;

      // SECURITY: Args reject shell metacharacters; minimal env allowlist + isolated HOME/cwd temp dir.
      const child = spawn(bin, spawnArgs, {
        cwd: tempDir,
        env: buildSafeNpxEnv(tempDir),
        shell: isWin && !useDirectNode,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      let stderr = "";
      let stdout = "";
      child.stdout?.on("data", (d: Buffer) => {
        stdout = (stdout + d.toString("utf8")).slice(-2000);
      });
      child.stderr?.on("data", (d: Buffer) => {
        stderr = (stderr + d.toString("utf8")).slice(-2000);
      });

      const timer = setTimeout(() => {
        child.kill();
        rejectPromise(new NangoError("INVALID_STATE", "npx skills add timed out after 90s"));
      }, NPX_TIMEOUT_MS);

      child.on("error", (err) => {
        clearTimeout(timer);
        rejectPromise(new NangoError("INVALID_STATE", `Failed to run npx: ${err.message}`));
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          const detail = (stderr || stdout).trim().split(/\r?\n/).slice(-3).join(" | ");
          rejectPromise(
            new NangoError("INVALID_STATE", `npx skills add exited with code ${code}: ${detail}`),
          );
          return;
        }
        resolvePromise();
      });
    });

    const collected: Array<{ path: string; content: Buffer }> = [];
    walkSkillFiles(tempDir, tempDir, collected);
    const source: SkillSource = {
      type: "npx",
      origin: extraArgs[0] ?? "npx",
      command: `npx skills add ${extraArgs.join(" ")}`,
      updatedAt: new Date().toISOString(),
    };
    return groupFilesIntoSkills(collected, source);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
