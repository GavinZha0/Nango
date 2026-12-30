// File-first workspace loader for ~/Nango/space/ (atomic snapshot, zero DB sync).
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, relative } from "node:path";
import {
  AgentDefinitionSchema,
  DEFAULT_DATA_SUBDIR,
  DEFAULT_GUARDRAILS_CONFIG,
  DEFAULT_NANGO_HOME_DIR_NAME,
  DEFAULT_SPACE_SUBDIR,
  DataSourceConfigSchema,
  ExternalEndpointConfigSchema,
  KbDefinitionSchema,
  McpServerConfigSchema,
  PolicyConfigSchema,
  ScheduleConfigSchema,
  SkillDefinitionSchema,
  SshHostConfigSchema,
  TeamDefinitionSchema,
  ToolGroupConfigSchema,
  alphabeticCompare,
  type AgentDefinition,
  type DataSourceConfig,
  type ExternalEndpointConfig,
  type KbDefinition,
  type KbFolderSummary,
  type McpServerConfig,
  type PolicyConfig,
  type ScheduleConfig,
  type SkillDefinition,
  type SshHostConfig,
  type TeamDefinition,
  type ToolGroupConfig,
  type WorkspaceLoadError,
  type WorkspaceSnapshot,
} from "@nango/shared";
import { parse as parseYaml } from "yaml";
import { filterValidGuardrailsRules } from "../guardrails/privacy.js";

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

const KB_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"]);
const KB_TEXT_EXTS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".csv",
  ".yaml",
  ".yml",
  ".json",
  ".xml",
]);

export function extractFirstProseParagraph(markdown: string, maxChars = 240): string {
  for (const block of markdown.split(/\r?\n\s*\r?\n/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#") || trimmed.startsWith("```") || trimmed.startsWith("![")) continue;
    const flat = trimmed.replace(/\s+/g, " ");
    if (flat) return flat.slice(0, maxChars);
  }
  return "";
}

function deriveKbFolders(pages: readonly string[]): KbFolderSummary[] {
  const counts = new Map<string, number>();
  for (const page of pages) {
    const slash = page.lastIndexOf("/");
    if (slash === -1) continue;
    const folder = page.slice(0, slash);
    // Ensure intermediate ancestor folders appear even if they only hold subfolders.
    const segs = folder.split("/");
    for (let i = 1; i < segs.length; i++) {
      const ancestor = segs.slice(0, i).join("/");
      if (!counts.has(ancestor)) counts.set(ancestor, 0);
    }
    counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => alphabeticCompare(a, b))
    .map(([folder, pageCount]) => ({ folder, pageCount }));
}

export function loadWorkspaceSnapshot(rootDir: string): WorkspaceSnapshot {
  const agents = new Map<string, AgentDefinition>();
  const teams = new Map<string, TeamDefinition>();
  const skills = new Map<string, SkillDefinition>();
  const kbs = new Map<string, KbDefinition>();
  const mcpServers = new Map<string, McpServerConfig>();
  const toolGroups = new Map<string, ToolGroupConfig>();
  const externalEndpoints = new Map<string, ExternalEndpointConfig>();
  const schedules = new Map<string, ScheduleConfig>();
  const sshHosts = new Map<string, SshHostConfig>();
  const dataSources = new Map<string, DataSourceConfig>();
  const errors: WorkspaceLoadError[] = [];
  let policies: PolicyConfig = {
    defaultAllowWrites: false,
    maxConsecutiveToolErrors: 3,
    blockedPaths: [],
    rules: [],
    guardrails: DEFAULT_GUARDRAILS_CONFIG,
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

  // 3b. kb/<id>/ (INDEX.md or README.md + hierarchical Markdown/text pages + assets/)
  const kbRootDir = join(rootDir, "kb");
  if (existsSync(kbRootDir)) {
    for (const entry of readdirSync(kbRootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const kbDir = join(kbRootDir, entry.name);
      try {
        const indexPath = join(kbDir, "INDEX.md");
        const readmePath = join(kbDir, "README.md");
        const indexFile = existsSync(indexPath)
          ? "INDEX.md"
          : existsSync(readmePath)
            ? "README.md"
            : "INDEX.md";
        const activeIndexPath = join(kbDir, indexFile);
        let meta: Record<string, unknown> = {};
        let indexBody = "";
        if (existsSync(activeIndexPath)) {
          const parsedMd = parseMarkdownFrontmatter(readFileSync(activeIndexPath, "utf8"));
          meta = parsedMd.meta;
          indexBody = parsedMd.body;
        }
        const allFiles = listRelativeFiles(kbDir);
        const pages: string[] = [];
        const assets: string[] = [];
        const sources: string[] = [];
        for (const f of allFiles) {
          if (f === indexFile || f.startsWith(".")) continue;
          if (f.startsWith("_sources/")) {
            sources.push(f);
            continue;
          }
          const ext = extname(f).toLowerCase();
          if (f.startsWith("assets/") || KB_IMAGE_EXTS.has(ext)) {
            assets.push(f);
          } else if (KB_TEXT_EXTS.has(ext)) {
            pages.push(f);
          }
        }
        pages.sort(alphabeticCompare);
        assets.sort(alphabeticCompare);
        sources.sort(alphabeticCompare);
        const rawDesc =
          typeof meta.description === "string" && meta.description.trim()
            ? meta.description.trim()
            : extractFirstProseParagraph(indexBody);
        const version = resolveSkillVersion(meta);
        const parsed = KbDefinitionSchema.parse({
          id: entry.name,
          name: typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : entry.name,
          description: rawDesc,
          ...(version ? { version } : {}),
          enabled: typeof meta.enabled === "boolean" ? meta.enabled : true,
          indexFile,
          dirPath: kbDir,
          pages,
          assets,
          sources,
          folders: deriveKbFolders(pages),
          pageCount: pages.length,
        });
        kbs.set(parsed.id, parsed);
      } catch (err) {
        errors.push({ path: kbDir, message: err instanceof Error ? err.message : String(err) });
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

  // 5b. config/schedules.yaml
  const schedulesPath = join(rootDir, "config", "schedules.yaml");
  if (existsSync(schedulesPath)) {
    try {
      const raw = parseYaml(readFileSync(schedulesPath, "utf8")) as {
        schedules?: unknown[];
      } | null;
      const list = Array.isArray(raw?.schedules) ? raw.schedules : [];
      for (const item of list) {
        try {
          const parsed = ScheduleConfigSchema.parse(item);
          schedules.set(parsed.id, parsed);
        } catch (err) {
          errors.push({
            path: schedulesPath,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      errors.push({
        path: schedulesPath,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 5c. config/ssh.yaml
  const sshPath = join(rootDir, "config", "ssh.yaml");
  if (existsSync(sshPath)) {
    try {
      const raw = parseYaml(readFileSync(sshPath, "utf8")) as { hosts?: unknown[] } | null;
      const list = Array.isArray(raw?.hosts) ? raw.hosts : [];
      for (const item of list) {
        try {
          const parsed = SshHostConfigSchema.parse(item);
          sshHosts.set(parsed.id, parsed);
        } catch (err) {
          errors.push({
            path: sshPath,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      errors.push({ path: sshPath, message: err instanceof Error ? err.message : String(err) });
    }
  }

  // 5d. config/datasources.yaml
  const dsPath = join(rootDir, "config", "datasources.yaml");
  if (existsSync(dsPath)) {
    try {
      const raw = parseYaml(readFileSync(dsPath, "utf8")) as { sources?: unknown[] } | null;
      const list = Array.isArray(raw?.sources) ? raw.sources : [];
      for (const item of list) {
        try {
          const parsed = DataSourceConfigSchema.parse(item);
          dataSources.set(parsed.id, parsed);
        } catch (err) {
          errors.push({
            path: dsPath,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      errors.push({ path: dsPath, message: err instanceof Error ? err.message : String(err) });
    }
  }

  // 6. config/policies.yaml
  const policyPath = join(rootDir, "config", "policies.yaml");
  if (existsSync(policyPath)) {
    try {
      const raw = parseYaml(readFileSync(policyPath, "utf8"));
      policies = PolicyConfigSchema.parse(raw ?? {});
      const checked = filterValidGuardrailsRules(policies.guardrails.sensitive.rules);
      if (checked.errors.length > 0) {
        policies = {
          ...policies,
          guardrails: {
            ...policies.guardrails,
            sensitive: {
              ...policies.guardrails.sensitive,
              rules: checked.valid,
            },
          },
        };
        for (const ruleErr of checked.errors) {
          errors.push({
            path: policyPath,
            message: `[guardrail-rule] Rule '${ruleErr.ruleId}': ${ruleErr.message}`,
          });
        }
      }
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
    kbs,
    mcpServers,
    toolGroups,
    externalEndpoints,
    schedules,
    sshHosts,
    dataSources,
    policies,
    errors,
  };
}
