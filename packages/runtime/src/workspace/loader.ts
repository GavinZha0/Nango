// File-first workspace loader for ~/Nango/space/ (atomic snapshot, zero DB sync).
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, relative } from "node:path";
import {
  AgentDefinitionSchema,
  DEFAULT_DATA_SUBDIR,
  DEFAULT_NANGO_HOME_DIR_NAME,
  DEFAULT_SPACE_SUBDIR,
  ExternalEndpointConfigSchema,
  McpServerConfigSchema,
  PolicyConfigSchema,
  SkillDefinitionSchema,
  TeamDefinitionSchema,
  ToolGroupConfigSchema,
  type AgentDefinition,
  type ExternalEndpointConfig,
  type McpServerConfig,
  type PolicyConfig,
  type SkillDefinition,
  type TeamDefinition,
  type ToolGroupConfig,
  type WorkspaceLoadError,
  type WorkspaceSnapshot,
} from "@nango/shared";
import { parse as parseYaml } from "yaml";

const WORKSPACE_DIRS = [
  "config",
  "agents",
  "teams",
  "skills",
  "kb",
  "workflows",
  "dashboards",
  "tests",
  "artifacts",
  "exports",
] as const;

export function resolveDefaultHomeDir(userHome = homedir()): string {
  return join(userHome, DEFAULT_NANGO_HOME_DIR_NAME);
}

export function resolveDefaultWorkspaceDir(userHome = homedir()): string {
  return join(resolveDefaultHomeDir(userHome), DEFAULT_SPACE_SUBDIR);
}

export function resolveDefaultDataDir(userHome = homedir()): string {
  return join(resolveDefaultHomeDir(userHome), DEFAULT_DATA_SUBDIR);
}

export function ensureWorkspaceScaffold(rootDir: string): void {
  mkdirSync(rootDir, { recursive: true });
  for (const dir of WORKSPACE_DIRS) {
    mkdirSync(join(rootDir, dir), { recursive: true });
  }
}

export function parseMarkdownFrontmatter(raw: string): {
  meta: Record<string, unknown>;
  body: string;
} {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw.trim() };
  const parsed = parseYaml(match[1] ?? "");
  const meta = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  return { meta, body: (match[2] ?? "").trim() };
}

function listRelativeFiles(dir: string, baseDir = dir): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listRelativeFiles(full, baseDir));
    } else if (entry.isFile()) {
      out.push(relative(baseDir, full).replace(/\\/g, "/"));
    }
  }
  return out;
}

export function resolveSkillVersion(meta: Record<string, unknown>): string | undefined {
  const metadata =
    meta.metadata && typeof meta.metadata === "object" && !Array.isArray(meta.metadata)
      ? (meta.metadata as Record<string, unknown>)
      : undefined;
  const raw = meta.version ?? metadata?.version;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return undefined;
}

export function loadWorkspaceSnapshot(rootDir: string): WorkspaceSnapshot {
  const agents = new Map<string, AgentDefinition>();
  const teams = new Map<string, TeamDefinition>();
  const skills = new Map<string, SkillDefinition>();
  const mcpServers = new Map<string, McpServerConfig>();
  const toolGroups = new Map<string, ToolGroupConfig>();
  const externalEndpoints = new Map<string, ExternalEndpointConfig>();
  const errors: WorkspaceLoadError[] = [];
  let policies: PolicyConfig = {
    defaultAllowWrites: false,
    maxConsecutiveToolErrors: 3,
    blockedPaths: [],
    rules: [],
  };

  // 1. agents/*.md
  const agentsDir = join(rootDir, "agents");
  if (existsSync(agentsDir)) {
    for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
      if (!entry.isFile() || extname(entry.name) !== ".md") continue;
      const filePath = join(agentsDir, entry.name);
      try {
        const { meta, body } = parseMarkdownFrontmatter(readFileSync(filePath, "utf8"));
        const fallbackId = basename(entry.name, ".md");
        const parsed = AgentDefinitionSchema.parse({
          ...meta,
          id: meta.id ?? fallbackId,
          name: meta.name ?? meta.id ?? fallbackId,
          systemPrompt: body,
          sourcePath: filePath,
        });
        agents.set(parsed.id, parsed);
      } catch (err) {
        errors.push({ path: filePath, message: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  // 2. teams/*.yaml | *.yml
  const teamsDir = join(rootDir, "teams");
  if (existsSync(teamsDir)) {
    for (const entry of readdirSync(teamsDir, { withFileTypes: true })) {
      const ext = extname(entry.name);
      if (!entry.isFile() || (ext !== ".yaml" && ext !== ".yml")) continue;
      const filePath = join(teamsDir, entry.name);
      try {
        const raw = parseYaml(readFileSync(filePath, "utf8")) as Record<string, unknown> | null;
        const fallbackId = basename(entry.name, ext);
        const parsed = TeamDefinitionSchema.parse({
          ...(raw ?? {}),
          id: raw?.id ?? fallbackId,
          name: raw?.name ?? raw?.id ?? fallbackId,
          sourcePath: filePath,
        });
        teams.set(parsed.id, parsed);
      } catch (err) {
        errors.push({ path: filePath, message: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  // 3. skills/<name>/SKILL.md
  const skillsDir = join(rootDir, "skills");
  if (existsSync(skillsDir)) {
    const normalizeScriptList = (raw: unknown): string[] => {
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => {
          const clean = x.trim().replace(/\\/g, "/").replace(/^\/+/, "");
          return clean.startsWith("scripts/") ? clean : `scripts/${clean}`;
        });
    };
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillDir = join(skillsDir, entry.name);
      const skillMd = join(skillDir, "SKILL.md");
      if (!existsSync(skillMd)) continue;
      try {
        const { meta, body } = parseMarkdownFrontmatter(readFileSync(skillMd, "utf8"));
        const files = listRelativeFiles(skillDir).filter(
          (f) => f !== "SKILL.md" && f !== ".nango-source.json",
        );
        const version = resolveSkillVersion(meta);
        let source = meta.source;
        const sourceFile = join(skillDir, ".nango-source.json");
        if (!source && existsSync(sourceFile)) {
          try {
            source = JSON.parse(readFileSync(sourceFile, "utf8"));
          } catch {
            // Ignore malformed provenance sidecar
          }
        }
        // CONTRACT: Directory name is the canonical skill id so file paths and lookups always match.
        const parsed = SkillDefinitionSchema.parse({
          ...meta,
          id: entry.name,
          name: meta.name ?? entry.name,
          ...(version ? { version } : {}),
          ...(source ? { source } : {}),
          scriptsOnSsh: normalizeScriptList(meta["scripts-on-ssh"] ?? meta.scriptsOnSsh),
          scriptsOnDb: normalizeScriptList(meta["scripts-on-db"] ?? meta.scriptsOnDb),
          body,
          dirPath: skillDir,
          files,
        });
        skills.set(parsed.id, parsed);
      } catch (err) {
        errors.push({ path: skillMd, message: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  // 4. config/mcp.json (servers + optional virtual tool groups)
  const mcpPath = join(rootDir, "config", "mcp.json");
  if (existsSync(mcpPath)) {
    try {
      const raw = JSON.parse(readFileSync(mcpPath, "utf8")) as
        | { servers?: Record<string, unknown>; groups?: Record<string, unknown> }
        | Record<string, unknown>;
      const hasEnvelope =
        raw &&
        typeof raw === "object" &&
        "servers" in raw &&
        raw.servers &&
        typeof raw.servers === "object";
      const entries = hasEnvelope
        ? Object.entries(raw.servers as Record<string, unknown>)
        : Object.entries(raw ?? {});
      for (const [id, cfg] of entries) {
        if (id === "groups") continue;
        const parsed = McpServerConfigSchema.parse({ ...(cfg as Record<string, unknown>), id });
        mcpServers.set(parsed.id, parsed);
      }
      if (
        raw &&
        typeof raw === "object" &&
        "groups" in raw &&
        raw.groups &&
        typeof raw.groups === "object"
      ) {
        for (const [id, cfg] of Object.entries(raw.groups as Record<string, unknown>)) {
          const parsed = ToolGroupConfigSchema.parse({ ...(cfg as Record<string, unknown>), id });
          toolGroups.set(parsed.id, parsed);
        }
      }
    } catch (err) {
      errors.push({ path: mcpPath, message: err instanceof Error ? err.message : String(err) });
    }
  }

  // 5. config/external-agents.yaml
  const externalPath = join(rootDir, "config", "external-agents.yaml");
  if (existsSync(externalPath)) {
    try {
      const raw = parseYaml(readFileSync(externalPath, "utf8")) as { endpoints?: unknown[] } | null;
      const list = Array.isArray(raw?.endpoints) ? raw.endpoints : [];
      for (const item of list) {
        try {
          const parsed = ExternalEndpointConfigSchema.parse(item);
          externalEndpoints.set(parsed.id, parsed);
        } catch (err) {
          errors.push({
            path: externalPath,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      errors.push({
        path: externalPath,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 6. config/policies.yaml
  const policyPath = join(rootDir, "config", "policies.yaml");
  if (existsSync(policyPath)) {
    try {
      const raw = parseYaml(readFileSync(policyPath, "utf8"));
      policies = PolicyConfigSchema.parse(raw ?? {});
    } catch (err) {
      errors.push({ path: policyPath, message: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    rootDir,
    loadedAt: new Date().toISOString(),
    agents,
    teams,
    skills,
    mcpServers,
    toolGroups,
    externalEndpoints,
    policies,
    errors,
  };
}
