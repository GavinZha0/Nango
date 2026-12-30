// File-first writers for ~/Nango/space/ assets (agents/*.md, skills/<id>/, config/mcp.json).
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AgentDefinitionSchema,
  DataSourceConfigSchema,
  ExternalEndpointConfigSchema,
  GuardrailsConfigSchema,
  McpServerConfigSchema,
  NangoError,
  ScheduleConfigSchema,
  SkillDefinitionSchema,
  SshHostConfigSchema,
  ToolGroupConfigSchema,
  type AgentDefinition,
  type DataSourceConfig,
  type ExternalEndpointConfig,
  type GuardrailsConfig,
  type McpServerConfig,
  type ScheduleConfig,
  type SkillDefinition,
  type SshHostConfig,
  type ToolGroupConfig,
} from "@nango/shared";
import { parse as parseYaml, parseDocument, stringify as stringifyYaml } from "yaml";
import { validateGuardrailsRules } from "../guardrails/privacy.js";
import { parseMarkdownFrontmatter, resolveSkillVersion } from "./loader.js";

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
    toolTimeoutSec: parsed.toolTimeoutSec,
    allowWrites: parsed.allowWrites,
    approvalMode: parsed.approvalMode,
  };
  if (parsed.icon) frontmatter.icon = parsed.icon;
  if (parsed.group) frontmatter.group = parsed.group;
  if (parsed.description) frontmatter.description = parsed.description;
  if (parsed.model) frontmatter.model = parsed.model;
  if (parsed.provider) frontmatter.provider = parsed.provider;
  if (parsed.credentialId) frontmatter.credentialId = parsed.credentialId;
  if (parsed.allowedTools?.length) frontmatter.allowedTools = parsed.allowedTools;
  if (parsed.deniedTools?.length) frontmatter.deniedTools = parsed.deniedTools;
  if (parsed.mcpServers.length) frontmatter.mcpServers = parsed.mcpServers;
  if (parsed.toolGroups.length) frontmatter.toolGroups = parsed.toolGroups;
  if (parsed.toolDiscoveryMode !== "direct") {
    frontmatter.toolDiscoveryMode = parsed.toolDiscoveryMode;
  }
  if (parsed.skills.length) frontmatter.skills = parsed.skills;
  if (parsed.kbs.length) frontmatter.kbs = parsed.kbs;
  if (parsed.sshHosts.length) frontmatter.sshHosts = parsed.sshHosts;
  if (parsed.dataSources.length) frontmatter.dataSources = parsed.dataSources;

  const content = `---\n${stringifyYaml(frontmatter).trim()}\n---\n\n${parsed.systemPrompt.trim()}\n`;
  writeAtomic(filePath, content);
  return parsed;
}

export function deleteAgentFile(rootDir: string, id: string): void {
  assertSafeId(id);
  if (id === "supervisor") {
    throw new NangoError("INVALID_STATE", "Cannot delete the default supervisor agent");
  }
  const filePath = join(rootDir, "agents", `${id}.md`);
  if (!existsSync(filePath)) return;
  rmSync(filePath, { force: true });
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
  if (parsed.scriptsOnSsh.length) frontmatter["scripts-on-ssh"] = parsed.scriptsOnSsh;
  if (parsed.scriptsOnDb.length) frontmatter["scripts-on-db"] = parsed.scriptsOnDb;
  if (parsed.source) frontmatter.source = parsed.source;

  const content = `---\n${stringifyYaml(frontmatter).trim()}\n---\n\n${parsed.body.trim()}\n`;
  writeAtomic(filePath, content);
  return parsed;
}

// SECURITY: Strictly confine every skill file operation inside ~/Nango/space/skills/<id>/.
function resolveSkillPath(rootDir: string, skillId: string, relPath: string): string {
  assertSafeId(skillId);
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (
    !cleanRel ||
    isAbsolute(relPath) ||
    cleanRel.split("/").some((s) => s === ".." || s === ".")
  ) {
    throw new NangoError("POLICY_DENIED", `Invalid skill file path: '${relPath}'`);
  }
  const skillDir = resolve(join(rootDir, "skills", skillId));
  const target = resolve(skillDir, cleanRel);
  if (target !== skillDir && !target.startsWith(`${skillDir}${sep}`)) {
    throw new NangoError("POLICY_DENIED", `Skill path escapes directory: '${relPath}'`);
  }
  if (existsSync(skillDir) && existsSync(target)) {
    const realRoot = realpathSync(skillDir);
    const realTarget = realpathSync(target);
    if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
      throw new NangoError("POLICY_DENIED", `Symlink escapes skill directory: '${relPath}'`);
    }
  }
  return target;
}

export interface SkillFileContent {
  path: string;
  encoding: "utf8" | "base64";
  content: string;
  size: number;
}

export function readSkillHelperFile(
  rootDir: string,
  skillId: string,
  relPath: string,
  maxBytes = 512 * 1024,
): SkillFileContent {
  const fullPath = resolveSkillPath(rootDir, skillId, relPath);
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
    throw new NangoError("NOT_FOUND", `Skill file not found: '${relPath}'`);
  }
  const buf = readFileSync(fullPath);
  if (buf.byteLength > maxBytes) {
    throw new NangoError(
      "INVALID_STATE",
      `Skill file '${relPath}' exceeds limit (${buf.byteLength} > ${maxBytes} bytes)`,
    );
  }
  const normalizedPath = relative(resolve(join(rootDir, "skills", skillId)), fullPath).replace(
    /\\/g,
    "/",
  );
  // NUL-byte heuristic distinguishes binary assets from UTF-8 text files.
  const isBinary = buf.subarray(0, Math.min(buf.length, 8192)).includes(0);
  return {
    path: normalizedPath,
    encoding: isBinary ? "base64" : "utf8",
    content: isBinary ? buf.toString("base64") : buf.toString("utf8"),
    size: buf.byteLength,
  };
}

export function saveRawSkillMd(rootDir: string, skillId: string, rawSkillMd: string): void {
  assertSafeId(skillId);
  const { meta, body } = parseMarkdownFrontmatter(rawSkillMd);
  const dirPath = join(rootDir, "skills", skillId);
  const version = resolveSkillVersion(meta);
  SkillDefinitionSchema.parse({
    ...meta,
    id: skillId,
    name: meta.name ?? skillId,
    ...(version ? { version } : {}),
    body,
    dirPath,
    files: [],
  });
  writeAtomic(
    join(dirPath, "SKILL.md"),
    rawSkillMd.endsWith("\n") ? rawSkillMd : `${rawSkillMd}\n`,
  );
}

export function writeSkillHelperFile(
  rootDir: string,
  skillId: string,
  relPath: string,
  content: string,
): void {
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (cleanRel === "SKILL.md") {
    saveRawSkillMd(rootDir, skillId, content);
    return;
  }
  const fullPath = resolveSkillPath(rootDir, skillId, cleanRel);
  writeAtomic(fullPath, content);
}

export function renameSkillHelperPath(
  rootDir: string,
  skillId: string,
  fromPath: string,
  toPath: string,
): void {
  const fromClean = fromPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const toClean = toPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (fromClean === "SKILL.md" || toClean === "SKILL.md") {
    throw new NangoError("INVALID_STATE", "Cannot rename SKILL.md");
  }
  const src = resolveSkillPath(rootDir, skillId, fromClean);
  const dst = resolveSkillPath(rootDir, skillId, toClean);
  if (!existsSync(src)) {
    throw new NangoError("NOT_FOUND", `Skill path not found: '${fromPath}'`);
  }
  if (existsSync(dst)) {
    throw new NangoError("INVALID_STATE", `Target path already exists: '${toPath}'`);
  }
  mkdirSync(dirname(dst), { recursive: true });
  renameSync(src, dst);
}

export function deleteSkillHelperPath(rootDir: string, skillId: string, relPath: string): void {
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (cleanRel === "SKILL.md") {
    throw new NangoError("INVALID_STATE", "Cannot delete SKILL.md; delete the skill instead");
  }
  const target = resolveSkillPath(rootDir, skillId, cleanRel);
  if (!existsSync(target)) {
    throw new NangoError("NOT_FOUND", `Skill path not found: '${relPath}'`);
  }
  rmSync(target, { recursive: true, force: true });
}

export function deleteSkillDir(rootDir: string, skillId: string): void {
  assertSafeId(skillId);
  const dirPath = join(rootDir, "skills", skillId);
  if (!existsSync(dirPath)) return;
  rmSync(dirPath, { recursive: true, force: true });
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

function readExternalEndpointsList(rootDir: string): ExternalEndpointConfig[] {
  const filePath = join(rootDir, "config", "external-agents.yaml");
  if (!existsSync(filePath)) return [];
  const raw = parseYaml(readFileSync(filePath, "utf8")) as { endpoints?: unknown[] } | null;
  if (!Array.isArray(raw?.endpoints)) return [];
  const out: ExternalEndpointConfig[] = [];
  for (const item of raw.endpoints) {
    const parsed = ExternalEndpointConfigSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function saveExternalEndpointConfig(
  rootDir: string,
  id: string,
  input: Partial<Omit<ExternalEndpointConfig, "id">>,
): ExternalEndpointConfig {
  assertSafeId(id);
  const parsed = ExternalEndpointConfigSchema.parse({ ...input, id });
  const existing = readExternalEndpointsList(rootDir);
  const idx = existing.findIndex((e) => e.id === id);
  if (idx >= 0) existing[idx] = parsed;
  else existing.push(parsed);
  const filePath = join(rootDir, "config", "external-agents.yaml");
  writeAtomic(filePath, `${stringifyYaml({ endpoints: existing }).trim()}\n`);
  return parsed;
}

export function deleteExternalEndpointConfig(rootDir: string, id: string): void {
  assertSafeId(id);
  const existing = readExternalEndpointsList(rootDir);
  const next = existing.filter((e) => e.id !== id);
  const filePath = join(rootDir, "config", "external-agents.yaml");
  if (!existsSync(filePath)) return;
  writeAtomic(filePath, `${stringifyYaml({ endpoints: next }).trim()}\n`);
}

function readSchedulesList(rootDir: string): ScheduleConfig[] {
  const filePath = join(rootDir, "config", "schedules.yaml");
  if (!existsSync(filePath)) return [];
  const raw = parseYaml(readFileSync(filePath, "utf8")) as { schedules?: unknown[] } | null;
  if (!Array.isArray(raw?.schedules)) return [];
  const out: ScheduleConfig[] = [];
  for (const item of raw.schedules) {
    const parsed = ScheduleConfigSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function saveScheduleConfig(
  rootDir: string,
  id: string,
  input: Partial<Omit<ScheduleConfig, "id">>,
): ScheduleConfig {
  assertSafeId(id);
  const parsed = ScheduleConfigSchema.parse({ ...input, id });
  const existing = readSchedulesList(rootDir);
  const idx = existing.findIndex((s) => s.id === id);
  if (idx >= 0) existing[idx] = parsed;
  else existing.push(parsed);
  const filePath = join(rootDir, "config", "schedules.yaml");
  writeAtomic(filePath, `${stringifyYaml({ schedules: existing }).trim()}\n`);
  return parsed;
}

export function deleteScheduleConfig(rootDir: string, id: string): void {
  assertSafeId(id);
  const existing = readSchedulesList(rootDir);
  const next = existing.filter((s) => s.id !== id);
  const filePath = join(rootDir, "config", "schedules.yaml");
  if (!existsSync(filePath)) return;
  writeAtomic(filePath, `${stringifyYaml({ schedules: next }).trim()}\n`);
}

function readSshHostsList(rootDir: string): SshHostConfig[] {
  const filePath = join(rootDir, "config", "ssh.yaml");
  if (!existsSync(filePath)) return [];
  const raw = parseYaml(readFileSync(filePath, "utf8")) as { hosts?: unknown[] } | null;
  if (!Array.isArray(raw?.hosts)) return [];
  const out: SshHostConfig[] = [];
  for (const item of raw.hosts) {
    const parsed = SshHostConfigSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function saveSshHostConfig(
  rootDir: string,
  id: string,
  input: Partial<Omit<SshHostConfig, "id">>,
): SshHostConfig {
  assertSafeId(id);
  const parsed = SshHostConfigSchema.parse({ ...input, id });
  const existing = readSshHostsList(rootDir);
  const idx = existing.findIndex((h) => h.id === id);
  if (idx >= 0) existing[idx] = parsed;
  else existing.push(parsed);
  const filePath = join(rootDir, "config", "ssh.yaml");
  writeAtomic(filePath, `${stringifyYaml({ hosts: existing }).trim()}\n`);
  return parsed;
}

export function deleteSshHostConfig(rootDir: string, id: string): void {
  assertSafeId(id);
  const existing = readSshHostsList(rootDir);
  const next = existing.filter((h) => h.id !== id);
  const filePath = join(rootDir, "config", "ssh.yaml");
  if (!existsSync(filePath)) return;
  writeAtomic(filePath, `${stringifyYaml({ hosts: next }).trim()}\n`);
}

function readDataSourcesList(rootDir: string): DataSourceConfig[] {
  const filePath = join(rootDir, "config", "datasources.yaml");
  if (!existsSync(filePath)) return [];
  const raw = parseYaml(readFileSync(filePath, "utf8")) as { sources?: unknown[] } | null;
  if (!Array.isArray(raw?.sources)) return [];
  const out: DataSourceConfig[] = [];
  for (const item of raw.sources) {
    const parsed = DataSourceConfigSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function saveDataSourceConfig(
  rootDir: string,
  id: string,
  input: Partial<Omit<DataSourceConfig, "id">>,
): DataSourceConfig {
  assertSafeId(id);
  const parsed = DataSourceConfigSchema.parse({ ...input, id });
  const existing = readDataSourcesList(rootDir);
  const idx = existing.findIndex((s) => s.id === id);
  if (idx >= 0) existing[idx] = parsed;
  else existing.push(parsed);
  const filePath = join(rootDir, "config", "datasources.yaml");
  writeAtomic(filePath, `${stringifyYaml({ sources: existing }).trim()}\n`);
  return parsed;
}

export function deleteDataSourceConfig(rootDir: string, id: string): void {
  assertSafeId(id);
  const existing = readDataSourcesList(rootDir);
  const next = existing.filter((s) => s.id !== id);
  const filePath = join(rootDir, "config", "datasources.yaml");
  if (!existsSync(filePath)) return;
  writeAtomic(filePath, `${stringifyYaml({ sources: next }).trim()}\n`);
}

export function getPoliciesFileVersion(rootDir: string): string {
  const filePath = join(rootDir, "config", "policies.yaml");
  const raw = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

// CONTRACT: Preserves comments and unrelated keys in policies.yaml via yaml Document API,
// enforces optimistic concurrency via file-hash version, and writes atomically.
export function saveGuardrailsConfig(
  rootDir: string,
  input: GuardrailsConfig,
  expectedVersion?: string,
): { guardrails: GuardrailsConfig; version: string } {
  const parsed = GuardrailsConfigSchema.parse(input);
  validateGuardrailsRules(parsed.sensitive.rules);

  const currentVersion = getPoliciesFileVersion(rootDir);
  if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
    throw new NangoError(
      "CONFLICT",
      "policies.yaml was changed by another admin — reload and try again.",
    );
  }

  const filePath = join(rootDir, "config", "policies.yaml");
  const raw = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const doc = parseDocument(raw || "{}\n");
  doc.set("guardrails", parsed);
  const rendered = doc.toString();
  writeAtomic(filePath, rendered.endsWith("\n") ? rendered : `${rendered}\n`);

  return {
    guardrails: parsed,
    version: getPoliciesFileVersion(rootDir),
  };
}
