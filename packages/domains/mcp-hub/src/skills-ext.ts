import {
  SkillVerificationError,
  type InvalidSkillEntry,
  type Skill as McpSkill,
} from "@modelcontextprotocol/client/ext/skills";
import { NangoError } from "@nango/shared";
import type { PooledClient } from "./connection-pool.js";

export interface McpSkillFileEntry {
  path: string;
  uri: string;
  size: number;
  digest: string;
}

export interface McpSkillSummary {
  uri: string;
  name: string;
  description: string;
  version: string;
  frontmatter: Record<string, unknown>;
  dynamic: boolean;
  files: McpSkillFileEntry[];
}

export interface McpSkillListingResult {
  supported: boolean;
  skills: McpSkillSummary[];
  invalid: InvalidSkillEntry[];
  ttlMs?: number;
  cacheScope?: string;
}

export type McpSkillFileReadResult =
  | {
      ok: true;
      uri: string;
      path: string;
      mimeType?: string;
      verified: boolean;
      encoding: "utf8" | "base64";
      content: string;
      size: number;
    }
  | {
      ok: false;
      verified: false;
      reason: string;
      uri: string;
      message: string;
      differences: string[];
    };

export interface McpDownloadedSkill {
  name: string;
  version: string;
  files: Array<{ path: string; content: Buffer }>;
}

function extractMcpSkillVersion(frontmatter: Record<string, unknown>): string {
  const metadata =
    frontmatter.metadata &&
    typeof frontmatter.metadata === "object" &&
    !Array.isArray(frontmatter.metadata)
      ? (frontmatter.metadata as Record<string, unknown>)
      : undefined;
  const raw = frontmatter.version ?? metadata?.version;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return "1.0.0";
}

function toSkillRelPath(skillUri: string, resourceUri: string): string {
  if (resourceUri === skillUri) return "SKILL.md";
  const slashIdx = skillUri.lastIndexOf("/");
  const rootPrefix = slashIdx >= 0 ? skillUri.slice(0, slashIdx + 1) : "";
  if (rootPrefix && resourceUri.startsWith(rootPrefix)) {
    try {
      return decodeURIComponent(resourceUri.slice(rootPrefix.length));
    } catch {
      return resourceUri.slice(rootPrefix.length);
    }
  }
  return resourceUri;
}

function summarizeMcpSkill(skill: McpSkill): McpSkillSummary {
  const fm = skill.frontmatter as Record<string, unknown>;
  const dynamic = skill.resources === "dynamic";
  const files: McpSkillFileEntry[] = Array.isArray(skill.resources)
    ? skill.resources.map((r) => ({
        path: toSkillRelPath(skill.uri, r.uri),
        uri: r.uri,
        size: r.size,
        digest: r.digest,
      }))
    : [];
  return {
    uri: skill.uri,
    name: skill.frontmatter.name,
    description: skill.frontmatter.description,
    version: extractMcpSkillVersion(fm),
    frontmatter: fm,
    dynamic,
    files,
  };
}

function isBinaryBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

async function resolveMcpSkillEntry(
  pooled: PooledClient,
  skillUri: string,
  timeoutMs: number,
): Promise<McpSkill> {
  const cached = pooled.skillsCache.get(skillUri);
  if (cached) return cached;
  try {
    const { skill } = await pooled.skillsClient.get(skillUri, { timeout: timeoutMs });
    pooled.skillsCache.set(skill.uri, skill);
    return skill;
  } catch {
    const listing = await pooled.skillsClient.list(undefined, { timeout: timeoutMs });
    for (const s of listing.skills) pooled.skillsCache.set(s.uri, s);
    const found = pooled.skillsCache.get(skillUri);
    if (!found) {
      throw new NangoError("NOT_FOUND", `MCP skill not found: '${skillUri}'`);
    }
    return found;
  }
}

export async function listMcpSkills(
  pooled: PooledClient,
  timeoutMs: number,
): Promise<McpSkillListingResult> {
  if (!pooled.skillsClient.supported) {
    return { supported: false, skills: [], invalid: [] };
  }
  const listing = await pooled.skillsClient.list(undefined, { timeout: timeoutMs });
  pooled.skillsCache.clear();
  for (const s of listing.skills) {
    pooled.skillsCache.set(s.uri, s);
  }
  return {
    supported: true,
    skills: listing.skills.map(summarizeMcpSkill),
    invalid: listing.invalid,
    ttlMs: listing.ttlMs,
    cacheScope: listing.cacheScope,
  };
}

export async function readMcpSkillFile(
  pooled: PooledClient,
  skillUri: string,
  relPath: string | undefined,
  timeoutMs: number,
): Promise<McpSkillFileReadResult> {
  const entry = await resolveMcpSkillEntry(pooled, skillUri, timeoutMs);
  const cleanRef = relPath?.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  const targetRef = !cleanRef || cleanRef === "SKILL.md" ? undefined : cleanRef;

  try {
    const file = await pooled.skillsClient.read(entry, targetRef, { timeout: timeoutMs });
    const binary = file.text === undefined && isBinaryBytes(file.bytes);
    const buf = Buffer.from(file.bytes);
    return {
      ok: true,
      uri: file.uri,
      path: targetRef ?? "SKILL.md",
      mimeType: file.mimeType,
      verified: file.verified,
      encoding: binary ? "base64" : "utf8",
      content: binary ? buf.toString("base64") : (file.text ?? buf.toString("utf8")),
      size: file.bytes.byteLength,
    };
  } catch (err) {
    if (err instanceof SkillVerificationError) {
      return {
        ok: false,
        verified: false,
        reason: err.reason,
        uri: err.uri,
        message: err.message,
        differences: [...err.differences],
      };
    }
    throw err;
  }
}

export async function downloadMcpSkillFiles(
  pooled: PooledClient,
  skillUri: string,
  timeoutMs: number,
): Promise<McpDownloadedSkill> {
  const entry = await resolveMcpSkillEntry(pooled, skillUri, timeoutMs);
  try {
    // Always read & verify SKILL.md first
    const manifest = await pooled.skillsClient.read(entry, undefined, { timeout: timeoutMs });
    const files: Array<{ path: string; content: Buffer }> = [
      { path: "SKILL.md", content: Buffer.from(manifest.bytes) },
    ];

    if (Array.isArray(entry.resources)) {
      for (const res of entry.resources) {
        const rel = toSkillRelPath(entry.uri, res.uri);
        if (!rel || rel === "SKILL.md") continue;
        const fetched = await pooled.skillsClient.read(entry, rel, { timeout: timeoutMs });
        files.push({ path: rel, content: Buffer.from(fetched.bytes) });
      }
    }

    const fm = entry.frontmatter as Record<string, unknown>;
    return {
      name: entry.frontmatter.name,
      version: extractMcpSkillVersion(fm),
      files,
    };
  } catch (err) {
    if (err instanceof SkillVerificationError) {
      throw new NangoError(
        "POLICY_DENIED",
        `Skill integrity verification failed (${err.reason}): ${err.message}`,
      );
    }
    throw err;
  }
}
