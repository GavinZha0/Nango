// File-first Codeflow storage (~/Nango/space/codeflows/<group>/<slug>.codeflow.js) with 10-version history.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeAtomicFile } from "@nango/kernel";
import {
  NangoError,
  type CodeflowDetailDto,
  type CodeflowSummaryDto,
  type CodeflowVersionDto,
} from "@nango/shared";
import { parseCodeflowSource } from "./parser.js";

const DEFAULT_GROUP = "general";
const FILE_EXT = ".codeflow.js";
const HISTORY_DIR = ".history";
const MAX_HISTORY_VERSIONS = 10;
const SAFE_SEG_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/;

function slugify(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

function normalizeSegment(raw: string | undefined, fallback: string): string {
  const slug = slugify(raw ?? "", fallback);
  return SAFE_SEG_RE.test(slug) ? slug : fallback;
}

export function computeCodeHash(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

// Inject or replace daemon-managed `version: N` inside `export const meta = { ... }`.
export function stampCodeflowVersion(code: string, version: number): string {
  const metaMatch = /(export\s+const\s+meta\s*=\s*\{)/.exec(code);
  if (!metaMatch) return code;
  const startIdx = metaMatch.index + metaMatch[0].length;
  // Find matching closing brace of `meta` object literal (shallow depth scan).
  let depth = 1;
  let endIdx = startIdx;
  while (endIdx < code.length && depth > 0) {
    const ch = code[endIdx]!;
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    endIdx++;
  }
  const metaBody = code.slice(startIdx, endIdx - 1);
  const versionRe = /(\bversion\s*:\s*)\d+/;
  const updatedBody = versionRe.test(metaBody)
    ? metaBody.replace(versionRe, `$1${version}`)
    : `\n  version: ${version},${metaBody}`;
  return `${code.slice(0, startIdx)}${updatedBody}${code.slice(endIdx - 1)}`;
}

export class LocalCodeflowStore {
  readonly rootDir: string;

  constructor(spaceDir: string) {
    this.rootDir = join(spaceDir, "codeflows");
  }

  private filePath(group: string, slug: string): string {
    return join(this.rootDir, group, `${slug}${FILE_EXT}`);
  }

  private historyDir(group: string, slug: string): string {
    return join(this.rootDir, HISTORY_DIR, group, slug);
  }

  private assertSafePair(group: string, slug: string): void {
    if (!SAFE_SEG_RE.test(group) || !SAFE_SEG_RE.test(slug)) {
      throw new NangoError("INVALID_STATE", `Invalid codeflow identifier '${group}/${slug}'.`);
    }
  }

  private pickUniqueSlug(group: string, desired: string): string {
    const base = normalizeSegment(desired, "codeflow");
    if (!existsSync(this.filePath(group, base))) return base;
    for (let i = 2; i <= 999; i++) {
      const candidate = `${base}-${i}`;
      if (!existsSync(this.filePath(group, candidate))) return candidate;
    }
    return `${base}-${Date.now().toString(36)}`;
  }

  async list(): Promise<CodeflowSummaryDto[]> {
    if (!existsSync(this.rootDir)) return [];
    const items: CodeflowSummaryDto[] = [];
    for (const groupEntry of readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!groupEntry.isDirectory() || groupEntry.name.startsWith(".")) continue;
      const groupPath = join(this.rootDir, groupEntry.name);
      for (const fileEntry of readdirSync(groupPath, { withFileTypes: true })) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith(FILE_EXT)) continue;
        const slug = fileEntry.name.slice(0, -FILE_EXT.length);
        const abs = join(groupPath, fileEntry.name);
        try {
          const code = readFileSync(abs, "utf8");
          const parsed = await parseCodeflowSource(code);
          const stat = statSync(abs);
          items.push({
            group: groupEntry.name,
            slug,
            title: parsed.meta.title,
            description: parsed.meta.description ?? "",
            version: parsed.meta.version ?? 1,
            updatedAt: stat.mtime.toISOString(),
            contentHash: computeCodeHash(code),
          });
        } catch {
          // Skip malformed files rather than breaking listing.
        }
      }
    }
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  listGroups(): string[] {
    if (!existsSync(this.rootDir)) return [];
    return readdirSync(this.rootDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  }

  async get(group: string, slug: string): Promise<CodeflowDetailDto | null> {
    this.assertSafePair(group, slug);
    const abs = this.filePath(group, slug);
    if (!existsSync(abs)) return null;
    const code = readFileSync(abs, "utf8");
    const parsed = await parseCodeflowSource(code);
    const stat = statSync(abs);
    return {
      group,
      slug,
      title: parsed.meta.title,
      description: parsed.meta.description ?? "",
      version: parsed.meta.version ?? 1,
      updatedAt: stat.mtime.toISOString(),
      contentHash: computeCodeHash(code),
      code,
      meta: parsed.meta,
    };
  }

  async findBySlug(ref: string): Promise<CodeflowDetailDto | null> {
    const trimmed = ref.trim().replace(/^\/+|\/+$/g, "");
    if (trimmed.includes("/")) {
      const [group, slug] = trimmed.split("/", 2);
      if (group && slug) return this.get(group, slug);
    }
    const all = await this.list();
    const match = all.find((it) => it.slug === trimmed);
    return match ? this.get(match.group, match.slug) : null;
  }

  async publish(opts: {
    code: string;
    group?: string;
    slug?: string;
    title?: string;
    baseHash?: string;
    force?: boolean;
  }): Promise<{ codeflow: CodeflowSummaryDto; created: boolean }> {
    const parsed = await parseCodeflowSource(opts.code);
    const group = normalizeSegment(opts.group, DEFAULT_GROUP);
    const title = opts.title?.trim() || parsed.meta.title;

    const requestedSlug = opts.slug?.trim() ? normalizeSegment(opts.slug, "codeflow") : undefined;
    const slug = requestedSlug ?? this.pickUniqueSlug(group, title);
    const abs = this.filePath(group, slug);
    const exists = existsSync(abs);

    let nextVersion = 1;
    if (exists) {
      const prevCode = readFileSync(abs, "utf8");
      const prevHash = computeCodeHash(prevCode);
      if (opts.baseHash && opts.baseHash !== prevHash && !opts.force) {
        throw new NangoError(
          "INVALID_STATE",
          `Codeflow '${group}/${slug}' changed on disk since this draft was created. Confirm overwrite to publish.`,
        );
      }
      const prevParsed = await parseCodeflowSource(prevCode).catch(() => null);
      const prevVersion = prevParsed?.meta.version ?? 1;
      nextVersion = prevVersion + 1;

      // Archive previous file before overwriting and prune beyond MAX_HISTORY_VERSIONS.
      const histDir = this.historyDir(group, slug);
      mkdirSync(histDir, { recursive: true });
      writeAtomicFile(join(histDir, `v${prevVersion}${FILE_EXT}`), prevCode);
      this.pruneHistory(histDir);
    }

    const stampedCode = stampCodeflowVersion(opts.code, nextVersion);
    mkdirSync(join(this.rootDir, group), { recursive: true });
    writeAtomicFile(abs, stampedCode);
    const stat = statSync(abs);

    return {
      created: !exists,
      codeflow: {
        group,
        slug,
        title,
        description: parsed.meta.description ?? "",
        version: nextVersion,
        updatedAt: stat.mtime.toISOString(),
        contentHash: computeCodeHash(stampedCode),
      },
    };
  }

  private pruneHistory(histDir: string): void {
    const entries = readdirSync(histDir)
      .map((name) => {
        const m = /^v(\d+)\.codeflow\.js$/.exec(name);
        return m ? { name, version: Number(m[1]) } : null;
      })
      .filter((x): x is { name: string; version: number } => x !== null)
      .sort((a, b) => b.version - a.version);
    for (const stale of entries.slice(MAX_HISTORY_VERSIONS)) {
      rmSync(join(histDir, stale.name), { force: true });
    }
  }

  listVersions(group: string, slug: string): CodeflowVersionDto[] {
    this.assertSafePair(group, slug);
    const histDir = this.historyDir(group, slug);
    if (!existsSync(histDir)) return [];
    return readdirSync(histDir)
      .map((name) => {
        const m = /^v(\d+)\.codeflow\.js$/.exec(name);
        if (!m) return null;
        const stat = statSync(join(histDir, name));
        return {
          version: Number(m[1]),
          updatedAt: stat.mtime.toISOString(),
          sizeBytes: stat.size,
        };
      })
      .filter((x): x is CodeflowVersionDto => x !== null)
      .sort((a, b) => b.version - a.version);
  }

  async restoreVersion(group: string, slug: string, version: number): Promise<CodeflowSummaryDto> {
    this.assertSafePair(group, slug);
    const histPath = join(this.historyDir(group, slug), `v${version}${FILE_EXT}`);
    if (!existsSync(histPath)) {
      throw new NangoError("NOT_FOUND", `Version v${version} not found for '${group}/${slug}'.`);
    }
    const oldCode = readFileSync(histPath, "utf8");
    const res = await this.publish({ code: oldCode, group, slug, force: true });
    return res.codeflow;
  }

  delete(group: string, slug: string): boolean {
    this.assertSafePair(group, slug);
    const abs = this.filePath(group, slug);
    if (!existsSync(abs)) return false;
    rmSync(abs, { force: true });
    const histDir = this.historyDir(group, slug);
    if (existsSync(histDir)) rmSync(histDir, { recursive: true, force: true });
    return true;
  }
}
