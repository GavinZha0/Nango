// File-first writers for ~/NangoSpace/ assets (agents/*.md, skills/<id>/SKILL.md, config/mcp.json).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AgentDefinitionSchema,
  McpServerConfigSchema,
  NangoError,
  SkillDefinitionSchema,
  ToolGroupConfigSchema,
  type AgentDefinition,
  type McpServerConfig,
  type SkillDefinition,
  type ToolGroupConfig,
} from "@nango/shared";
import { stringify as stringifyYaml } from "yaml";

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;

function assertSafeId(id: string): void {
  if (!SAFE_ID.test(id)) {
    throw new NangoError("INVALID_STATE", `Invalid asset id: '${id}'`);
  }
}

function writeAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, filePath);
}

export function saveAgentFile(
  rootDir: string,
  id: string,
  input: Partial<Omit<AgentDefinition, "id" | "sourcePath">>,
): AgentDefinition {
  assertSafeId(id);
  const filePath = join(rootDir, "agents", `${id}.md`);
  const parsed = AgentDefinitionSchema.parse({
    ...input,
    id,
    name: input.name ?? id,
    sourcePath: filePath,
  });
  const frontmatter: Record<string, unknown> = {
    name: parsed.name,
    role: parsed.role,
    strategy: parsed.strategy,
    temperature: parsed.temperature,
    maxSteps: parsed.maxSteps,
    allowWrites: parsed.allowWrites,
    approvalMode: parsed.approvalMode,
  };
  if (parsed.description) frontmatter.description = parsed.description;
  if (parsed.model) frontmatter.model = parsed.model;
  if (parsed.provider) frontmatter.provider = parsed.provider;
  if (parsed.credentialId) frontmatter.credentialId = parsed.credentialId;
  if (parsed.allowedTools?.length) frontmatter.allowedTools = parsed.allowedTools;
  if (parsed.deniedTools?.length) frontmatter.deniedTools = parsed.deniedTools;
  if (parsed.mcpServers.length) frontmatter.mcpServers = parsed.mcpServers;
  if (parsed.skills.length) frontmatter.skills = parsed.skills;

  const content = `---\n${stringifyYaml(frontmatter).trim()}\n---\n\n${parsed.systemPrompt.trim()}\n`;
  writeAtomic(filePath, content);
  return parsed;
}

export function saveSkillFile(
  rootDir: string,
  id: string,
  input: Partial<Omit<SkillDefinition, "id" | "dirPath" | "files">>,
): SkillDefinition {
  assertSafeId(id);
  const dirPath = join(rootDir, "skills", id);
  const filePath = join(dirPath, "SKILL.md");
  const parsed = SkillDefinitionSchema.parse({
    ...input,
    id,
    name: input.name ?? id,
    body: input.body ?? "",
    dirPath,
    files: [],
  });
  const frontmatter: Record<string, unknown> = {
    name: parsed.name,
    version: parsed.version,
  };
  if (parsed.description) frontmatter.description = parsed.description;

  const content = `---\n${stringifyYaml(frontmatter).trim()}\n---\n\n${parsed.body.trim()}\n`;
  writeAtomic(filePath, content);
  return parsed;
}

export function saveMcpServerConfig(
  rootDir: string,
  id: string,
  input: Partial<Omit<McpServerConfig, "id">>,
): McpServerConfig {
  assertSafeId(id);
  const parsed = McpServerConfigSchema.parse({ ...input, id });
  const mcpPath = join(rootDir, "config", "mcp.json");
  let doc: {
    servers: Record<string, Omit<McpServerConfig, "id">>;
    groups?: Record<string, unknown>;
  } = {
    servers: {},
  };
  if (existsSync(mcpPath)) {
    const raw = JSON.parse(readFileSync(mcpPath, "utf8")) as {
      servers?: Record<string, Omit<McpServerConfig, "id">>;
      groups?: Record<string, unknown>;
    };
    if (raw && typeof raw === "object") {
      doc = {
        servers: raw.servers ? { ...raw.servers } : {},
        ...(raw.groups ? { groups: raw.groups } : {}),
      };
    }
  }
  const { id: _ignored, ...rest } = parsed;
  doc.servers[id] = rest;
  writeAtomic(mcpPath, JSON.stringify(doc, null, 2) + "\n");
  return parsed;
}

export function deleteMcpServerConfig(rootDir: string, id: string): void {
  assertSafeId(id);
  const mcpPath = join(rootDir, "config", "mcp.json");
  if (!existsSync(mcpPath)) return;
  const raw = JSON.parse(readFileSync(mcpPath, "utf8")) as {
    servers?: Record<string, Omit<McpServerConfig, "id">>;
    groups?: Record<string, unknown>;
  };
  if (!raw || typeof raw !== "object" || !raw.servers || !(id in raw.servers)) return;
  const nextServers = { ...raw.servers };
  delete nextServers[id];
  const doc = {
    servers: nextServers,
    ...(raw.groups ? { groups: raw.groups } : {}),
  };
  writeAtomic(mcpPath, JSON.stringify(doc, null, 2) + "\n");
}

export function saveToolGroupConfig(
  rootDir: string,
  id: string,
  input: Partial<Omit<ToolGroupConfig, "id">>,
): ToolGroupConfig {
  assertSafeId(id);
  const parsed = ToolGroupConfigSchema.parse({ ...input, id });
  const mcpPath = join(rootDir, "config", "mcp.json");
  let doc: {
    servers: Record<string, unknown>;
    groups: Record<string, Omit<ToolGroupConfig, "id">>;
  } = { servers: {}, groups: {} };
  if (existsSync(mcpPath)) {
    const raw = JSON.parse(readFileSync(mcpPath, "utf8")) as {
      servers?: Record<string, unknown>;
      groups?: Record<string, Omit<ToolGroupConfig, "id">>;
    };
    if (raw && typeof raw === "object") {
      doc = {
        servers: raw.servers ? { ...raw.servers } : {},
        groups: raw.groups ? { ...raw.groups } : {},
      };
    }
  }
  const { id: _ignored, ...rest } = parsed;
  doc.groups[id] = rest;
  writeAtomic(mcpPath, JSON.stringify(doc, null, 2) + "\n");
  return parsed;
}

export function deleteToolGroupConfig(rootDir: string, id: string): void {
  assertSafeId(id);
  const mcpPath = join(rootDir, "config", "mcp.json");
  if (!existsSync(mcpPath)) return;
  const raw = JSON.parse(readFileSync(mcpPath, "utf8")) as {
    servers?: Record<string, unknown>;
    groups?: Record<string, Omit<ToolGroupConfig, "id">>;
  };
  if (!raw || typeof raw !== "object" || !raw.groups || !(id in raw.groups)) return;
  const nextGroups = { ...raw.groups };
  delete nextGroups[id];
  const doc = {
    servers: raw.servers ?? {},
    ...(Object.keys(nextGroups).length > 0 ? { groups: nextGroups } : {}),
  };
  writeAtomic(mcpPath, JSON.stringify(doc, null, 2) + "\n");
}
