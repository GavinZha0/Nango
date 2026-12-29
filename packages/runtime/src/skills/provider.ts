// Progressive-disclosure SkillToolProvider (read_skill, read_skill_file).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  NangoError,
  toolError,
  type CapabilityGrant,
  type PromptBlock,
  type SkillDefinition,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";
import { readSkillHelperFile } from "../workspace/writer.js";

export interface SkillProviderOptions {
  rootDir: string;
  getSkills: () => ReadonlyMap<string, SkillDefinition>;
  maxFileBytes?: number;
}

const INLINE_FILES_THRESHOLD = 20;
const MAX_LIST_RESULTS = 200;

export function formatAvailableSkillsPrompt(
  skills: readonly SkillDefinition[],
): string | undefined {
  if (skills.length === 0) return undefined;
  const lines = skills.map((s) =>
    s.description ? `- \`${s.id}\`: ${s.description.slice(0, 240)}` : `- \`${s.id}\``,
  );
  return `## Available Skills\nUse \`read_skill\` when a task matches a skill below:\n${lines.join("\n")}`;
}

export class SkillToolProvider implements ToolProvider {
  readonly namespace = "skills";
  private readonly opts: SkillProviderOptions;
  private readonly agentBoundSkills = new Map<string, Set<string>>();

  constructor(opts: SkillProviderOptions) {
    this.opts = opts;
  }

  async listTools(caps: CapabilityGrant): Promise<ToolDefinition[]> {
    const all = this.opts.getSkills();
    const bound = new Set<string>();
    for (const ref of caps.skills ?? []) {
      const skill = all.get(ref) ?? [...all.values()].find((s) => s.name === ref);
      if (skill) bound.add(skill.id);
    }
    this.agentBoundSkills.set(this.scopeKey(caps.agentId, caps.userId), bound);
    if (bound.size === 0) return [];

    return [
      {
        name: "read_skill",
        description:
          "Read a bound skill's SKILL.md instructions and file overview. Pass optional folder or query to filter helper files in large skills.",
        inputSchema: {
          type: "object",
          properties: {
            skill: { type: "string", description: "Skill id or name from Available Skills" },
            folder: {
              type: "string",
              description: "Optional folder prefix to filter helper files (e.g. references)",
            },
            query: {
              type: "string",
              description: "Optional substring filter on helper file paths",
            },
          },
          required: ["skill"],
        },
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "read_skill_file",
        description:
          "Read the text contents of a helper file inside a bound skill, with optional 1-based line offset and limit.",
        inputSchema: {
          type: "object",
          properties: {
            skill: { type: "string", description: "Skill id or name" },
            path: { type: "string", description: "Relative file path (e.g. references/schema.md)" },
            offset: { type: "number", description: "1-based starting line (default 1)" },
            limit: { type: "number", description: "Optional max lines to read" },
          },
          required: ["skill", "path"],
        },
        isWrite: false,
        riskLevel: "low",
      },
    ];
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    const skillRef = typeof input.skill === "string" ? input.skill.trim() : "";
    if (!skillRef) {
      throw new NangoError("INVALID_STATE", `${toolName} requires 'skill'`);
    }
    const skill = this.resolveBoundSkill(skillRef, ctx);

    if (toolName === "read_skill") {
      const skillMd = readFileSync(join(skill.dirPath, "SKILL.md"), "utf8");
      const folderCounts = new Map<string, number>();
      for (const f of skill.files) {
        const top = f.includes("/") ? f.split("/")[0]! : ".";
        folderCounts.set(top, (folderCounts.get(top) ?? 0) + 1);
      }
      const folder =
        typeof input.folder === "string"
          ? input.folder
              .trim()
              .replace(/\\/g, "/")
              .replace(/^\/+|\/+$/g, "")
          : "";
      const query = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
      const hasFilter = Boolean(folder || query);
      const matched = hasFilter
        ? skill.files.filter((f) => {
            if (folder && f !== folder && !f.startsWith(`${folder}/`)) return false;
            if (query && !f.toLowerCase().includes(query)) return false;
            return true;
          })
        : skill.files;
      const includeFiles = hasFilter || skill.files.length <= INLINE_FILES_THRESHOLD;
      return {
        id: skill.id,
        name: skill.name,
        version: skill.version,
        skillMd,
        totalFiles: skill.files.length,
        folders: [...folderCounts.entries()].map(([f, count]) => ({ folder: f, count })),
        ...(includeFiles
          ? {
              files: matched.slice(0, MAX_LIST_RESULTS),
              ...(hasFilter ? { matchedTotal: matched.length } : {}),
              ...(matched.length > MAX_LIST_RESULTS ? { truncated: true } : {}),
            }
          : {}),
        ...(skill.scriptsOnSsh.length ? { scriptsOnSsh: skill.scriptsOnSsh } : {}),
        ...(skill.scriptsOnDb.length ? { scriptsOnDb: skill.scriptsOnDb } : {}),
      };
    }

    if (toolName === "read_skill_file") {
      const relPath = typeof input.path === "string" ? input.path.trim() : "";
      if (!relPath) {
        throw new NangoError("INVALID_STATE", "read_skill_file requires 'path'");
      }
      const file = readSkillHelperFile(
        this.opts.rootDir,
        skill.id,
        relPath,
        this.opts.maxFileBytes,
      );
      if (file.encoding === "base64") {
        return toolError(
          "INVALID_ARGUMENT",
          `File '${relPath}' is binary (${file.size} bytes) and cannot be read as text.`,
        );
      }
      if (typeof input.offset === "number" || typeof input.limit === "number") {
        const lines = file.content.split(/\r?\n/);
        const offset = Math.max(1, Math.floor(Number(input.offset ?? 1)));
        const limit =
          typeof input.limit === "number"
            ? Math.max(1, Math.min(5000, Math.floor(input.limit)))
            : lines.length;
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        return {
          path: file.path,
          size: file.size,
          totalLines: lines.length,
          startLine: offset,
          endLine: offset + slice.length - 1,
          content: slice.join("\n"),
        };
      }
      return { path: file.path, size: file.size, content: file.content };
    }

    throw new NangoError("NOT_FOUND", `Unknown skills tool: ${toolName}`);
  }

  promptBlocks(caps: CapabilityGrant): PromptBlock[] {
    const all = this.opts.getSkills();
    const bound: SkillDefinition[] = [];
    const seen = new Set<string>();
    for (const ref of caps.skills ?? []) {
      const skill = all.get(ref) ?? [...all.values()].find((s) => s.name === ref);
      if (skill && !seen.has(skill.id)) {
        seen.add(skill.id);
        bound.push(skill);
      }
    }
    if (bound.length === 0) return [];
    const lines = bound.map((s) =>
      s.description ? `- \`${s.id}\`: ${s.description.slice(0, 240)}` : `- \`${s.id}\``,
    );
    return [
      {
        id: "skills.catalog",
        slot: "capabilities",
        placement: "system",
        title: "Available Skills",
        text: `Use \`read_skill\` when a task matches a skill below:\n${lines.join("\n")}`,
        requiresTools: ["read_skill", "read_skill_file"],
        overflowHint: "use read_skill",
      },
    ];
  }

  private scopeKey(agentId: string, userId?: string): string {
    return `${agentId}::${userId ?? ""}`;
  }

  private resolveBoundSkill(ref: string, ctx: ToolExecContext): SkillDefinition {
    const bound =
      this.agentBoundSkills.get(this.scopeKey(ctx.agentId, ctx.userId)) ??
      this.agentBoundSkills.get(this.scopeKey(ctx.agentId));
    const all = this.opts.getSkills();
    const skill = all.get(ref) ?? [...all.values()].find((s) => s.name === ref);
    if (!skill || !bound?.has(skill.id)) {
      // SECURITY: Clean failure envelope — never leak unbound skill names.
      throw new NangoError("NOT_FOUND", `No skill named "${ref}" is available`);
    }
    return skill;
  }
}
