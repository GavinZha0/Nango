// Progressive-disclosure SkillToolProvider (get_skill, list_skill_files, get_skill_file).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  NangoError,
  type CapabilityGrant,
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
    s.description ? `- ${s.id}: ${s.description.slice(0, 240)}` : `- ${s.id}`,
  );
  return `## Available Skills\nUse \`get_skill\` when a task matches a skill below:\n${lines.join("\n")}`;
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
        name: "get_skill",
        description:
          "Load a bound skill's SKILL.md instructions and file overview. Small skills include the full file list; larger skills return folder counts.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Skill id or name from Available Skills" },
          },
          required: ["name"],
        },
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "list_skill_files",
        description:
          "List helper files inside a bound skill, optionally filtered by subfolder or keyword.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Skill id or name" },
            folder: { type: "string", description: "Optional folder prefix (e.g. references)" },
            query: { type: "string", description: "Optional substring filter on file paths" },
          },
          required: ["name"],
        },
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "get_skill_file",
        description: "Read the text contents of a helper file inside a bound skill.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Skill id or name" },
            path: { type: "string", description: "Relative file path (e.g. references/schema.md)" },
          },
          required: ["name", "path"],
        },
        isWrite: false,
        riskLevel: "low",
      },
    ];
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    const skillName = typeof input.name === "string" ? input.name.trim() : "";
    if (!skillName) {
      throw new NangoError("INVALID_STATE", `${toolName} requires 'name'`);
    }
    const skill = this.resolveBoundSkill(skillName, ctx);

    if (toolName === "get_skill") {
      const skillMd = readFileSync(join(skill.dirPath, "SKILL.md"), "utf8");
      const folderCounts = new Map<string, number>();
      for (const f of skill.files) {
        const top = f.includes("/") ? f.split("/")[0]! : ".";
        folderCounts.set(top, (folderCounts.get(top) ?? 0) + 1);
      }
      return {
        id: skill.id,
        name: skill.name,
        version: skill.version,
        skillMd,
        totalFiles: skill.files.length,
        folders: [...folderCounts.entries()].map(([folder, count]) => ({ folder, count })),
        ...(skill.files.length <= INLINE_FILES_THRESHOLD ? { files: skill.files } : {}),
        ...(skill.scriptsOnSsh.length ? { scriptsOnSsh: skill.scriptsOnSsh } : {}),
        ...(skill.scriptsOnDb.length ? { scriptsOnDb: skill.scriptsOnDb } : {}),
      };
    }

    if (toolName === "list_skill_files") {
      const folder =
        typeof input.folder === "string"
          ? input.folder
              .trim()
              .replace(/\\/g, "/")
              .replace(/^\/+|\/+$/g, "")
          : "";
      const query = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
      const matched = skill.files.filter((f) => {
        if (folder && f !== folder && !f.startsWith(`${folder}/`)) return false;
        if (query && !f.toLowerCase().includes(query)) return false;
        return true;
      });
      return {
        skill: skill.id,
        total: matched.length,
        truncated: matched.length > MAX_LIST_RESULTS,
        files: matched.slice(0, MAX_LIST_RESULTS),
      };
    }

    if (toolName === "get_skill_file") {
      const relPath = typeof input.path === "string" ? input.path.trim() : "";
      if (!relPath) {
        throw new NangoError("INVALID_STATE", "get_skill_file requires 'path'");
      }
      const file = readSkillHelperFile(
        this.opts.rootDir,
        skill.id,
        relPath,
        this.opts.maxFileBytes,
      );
      if (file.encoding === "base64") {
        return {
          isError: true,
          message: `File '${relPath}' is binary (${file.size} bytes) and cannot be read as text`,
        };
      }
      return { path: file.path, size: file.size, content: file.content };
    }

    throw new NangoError("NOT_FOUND", `Unknown skills tool: ${toolName}`);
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
