// File-first workspace asset contracts for ~/Nango/space/.
import { z } from "zod";
import { DEFAULT_GUARDRAILS_CONFIG, GuardrailsConfigSchema } from "./guardrails.js";

export const DEFAULT_NANGO_HOME_DIR_NAME = "Nango";
export const DEFAULT_SPACE_SUBDIR = "space";
export const DEFAULT_DATA_SUBDIR = "data";
export const DEFAULT_MAX_STEPS = 30;

// CONTRACT: Standard alphabetical comparison with numeric value support across frontend and backend.
export function alphabeticCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
}

export const AgentRoleSchema = z.enum([
  "specialist",
  "supervisor",
  "secretary",
  "evaluator",
  "tester",
]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const AgentDefinitionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  icon: z.string().min(1).optional(),
  group: z.string().optional(),
  role: AgentRoleSchema.default("specialist"),
  description: z.string().optional(),
  model: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  credentialId: z.string().min(1).optional(),
  strategy: z.enum(["react", "plan_execute", "supervisor"]).default("react"),
  temperature: z.number().min(0).max(2).default(0.3),
  maxSteps: z.number().int().positive().max(200).default(DEFAULT_MAX_STEPS),
  contextWindowTokens: z.number().int().positive().optional(),
  toolTimeoutSec: z.number().int().min(10).max(600).default(60),
  allowedTools: z.array(z.string()).optional(),
  deniedTools: z.array(z.string()).optional(),
  allowWrites: z.boolean().default(false),
  approvalMode: z.enum(["auto", "never"]).default("auto"),
  a2ui: z.boolean().optional(),
  html: z.boolean().optional(),
  slides: z.boolean().optional(),
  codeflow: z.boolean().optional(),
  memoryScope: z.enum(["shared", "per_agent"]).optional(),
  mcpServers: z
    .array(
      z
        .string()
        .min(1)
        .refine((s) => s.trim() !== "*", {
          message: "Wildcard '*' is not allowed in mcpServers; list server IDs explicitly",
        }),
    )
    .default([]),
  toolGroups: z.array(z.string()).default([]),
  toolDiscoveryMode: z.enum(["direct", "smart"]).default("direct"),
  skills: z.array(z.string()).default([]),
  kbs: z.array(z.string()).default([]),
  sshHosts: z.array(z.string()).default([]),
  dataSources: z.array(z.string()).default([]),
  systemPrompt: z.string().default(""),
  sourcePath: z.string(),
});
export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;

export const TeamDefinitionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  mode: z.enum(["supervisor", "plan_execute"]).default("supervisor"),
  leadAgentId: z.string().min(1),
  memberAgentIds: z.array(z.string().min(1)).default([]),
  maxConcurrentRuns: z.number().int().positive().max(16).default(4),
  sourcePath: z.string(),
});
export type TeamDefinition = z.infer<typeof TeamDefinitionSchema>;

export const SkillSourceSchema = z.object({
  type: z.enum(["local", "github", "npx", "url", "mcp"]),
  origin: z.string().min(1),
  command: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type SkillSource = z.infer<typeof SkillSourceSchema>;

export const SKILL_NAME_MAX_LENGTH = 64;
export const SKILL_DESCRIPTION_MAX_LENGTH = 1024;
export const SKILL_RECOMMENDED_MAX_LINES = 500;

export const SkillDefinitionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  version: z.string().default("1.0.0"),
  scriptsOnSsh: z.array(z.string()).default([]),
  scriptsOnDb: z.array(z.string()).default([]),
  source: SkillSourceSchema.optional(),
  body: z.string(),
  dirPath: z.string(),
  files: z.array(z.string()).default([]),
});
export type SkillDefinition = z.infer<typeof SkillDefinitionSchema>;

export interface SkillValidationIssue {
  level: "error" | "warning";
  field: "name" | "description" | "body";
  message: string;
}

export function validateSkillStandard(input: {
  id?: string;
  name: string;
  description?: string;
  body: string;
}): SkillValidationIssue[] {
  const issues: SkillValidationIssue[] = [];
  const name = input.name.trim();
  const description = (input.description ?? "").trim();

  if (!name) {
    issues.push({ level: "error", field: "name", message: "Missing frontmatter name" });
  } else {
    if (name.length > SKILL_NAME_MAX_LENGTH) {
      issues.push({
        level: "error",
        field: "name",
        message: `Name exceeds ${SKILL_NAME_MAX_LENGTH} chars (${name.length})`,
      });
    }
    if (input.id && name !== input.id) {
      issues.push({
        level: "warning",
        field: "name",
        message: `Name "${name}" differs from directory "${input.id}"`,
      });
    }
  }

  if (!description) {
    issues.push({
      level: "warning",
      field: "description",
      message: "Missing description (agents rely on it to know when to activate)",
    });
  } else if (description.length > SKILL_DESCRIPTION_MAX_LENGTH) {
    issues.push({
      level: "error",
      field: "description",
      message: `Description exceeds ${SKILL_DESCRIPTION_MAX_LENGTH} chars (${description.length})`,
    });
  }

  const lineCount = input.body ? input.body.split(/\r?\n/).length : 0;
  if (lineCount > SKILL_RECOMMENDED_MAX_LINES) {
    issues.push({
      level: "warning",
      field: "body",
      message: `SKILL.md body has ${lineCount} lines (recommended ≤ ${SKILL_RECOMMENDED_MAX_LINES}; move details to references/)`,
    });
  }

  return issues;
}

export const KbFolderSummarySchema = z.object({
  folder: z.string(),
  pageCount: z.number().int().nonnegative(),
});
export type KbFolderSummary = z.infer<typeof KbFolderSummarySchema>;

export const KbDefinitionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  version: z.string().default("1.0.0"),
  enabled: z.boolean().default(true),
  indexFile: z.string().default("INDEX.md"),
  dirPath: z.string(),
  pages: z.array(z.string()).default([]),
  assets: z.array(z.string()).default([]),
  sources: z.array(z.string()).default([]),
  folders: z.array(KbFolderSummarySchema).default([]),
  pageCount: z.number().int().nonnegative().default(0),
});
export type KbDefinition = z.infer<typeof KbDefinitionSchema>;

export const McpServerConfigSchema = z.object({
  id: z.string().min(1),
  group: z.string().optional(),
  transport: z.enum(["stdio", "streamable-http", "openapi"]),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  url: z.string().optional(),
  specUrl: z.string().optional(),
  specPath: z.string().optional(),
  baseUrl: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  // SECURITY: Never store raw secrets in mcp.json — reference OS Keychain entry by logical name.
  credentialRef: z.string().optional(),
  enabled: z.boolean().default(true),
  toolFilter: z.array(z.string()).optional(),
  maxResponseChars: z.number().int().positive().optional(),
  // SECURITY: Opt-in admin flag; third-party MCP server instructions are NOT injected into system prompt by default.
  trustInstructions: z.boolean().default(false).optional(),
  // Per-server MCP Apps (io.modelcontextprotocol/ui) capability negotiation toggle (default true).
  interactiveUi: z.boolean().default(true).optional(),
});
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const ToolGroupMemberSchema = z.object({
  serverId: z.string().min(1),
  tools: z.array(z.string().min(1)).optional(),
});
export type ToolGroupMember = z.infer<typeof ToolGroupMemberSchema>;

export const ToolGroupConfigSchema = z.object({
  id: z.string().min(1),
  description: z.string().default(""),
  members: z.array(ToolGroupMemberSchema).default([]),
});
export type ToolGroupConfig = z.infer<typeof ToolGroupConfigSchema>;

export const ScheduleTargetTypeSchema = z.enum(["agent", "codeflow", "test_suite"]);
export type ScheduleTargetType = z.infer<typeof ScheduleTargetTypeSchema>;

export const ScheduleIntervalUnitSchema = z.enum(["minute", "hour", "day", "week", "month"]);
export type ScheduleIntervalUnit = z.infer<typeof ScheduleIntervalUnitSchema>;

export const ScheduleConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  targetType: ScheduleTargetTypeSchema.default("agent"),
  targetId: z.string().min(1),
  goal: z.string().default(""),
  inputs: z.record(z.string(), z.unknown()).optional(),
  startAt: z.string().min(1),
  endAt: z.string().nullable().optional(),
  intervalValue: z.number().int().positive().nullable().optional(),
  intervalUnit: ScheduleIntervalUnitSchema.nullable().optional(),
  timezone: z.string().min(1).default("UTC"),
  ownerUserId: z.string().min(1).optional(),
});
export type ScheduleConfig = z.infer<typeof ScheduleConfigSchema>;

export const PolicyRuleConfigSchema = z.object({
  toolPattern: z.string().min(1),
  action: z.enum(["allow", "deny", "require_approval"]),
  reason: z.string().min(1),
});
export type PolicyRuleConfig = z.infer<typeof PolicyRuleConfigSchema>;

export const PolicyConfigSchema = z.object({
  defaultAllowWrites: z.boolean().default(false),
  maxConsecutiveToolErrors: z.number().int().positive().max(20).default(3),
  blockedPaths: z.array(z.string()).default([]),
  rules: z.array(PolicyRuleConfigSchema).default([]),
  guardrails: GuardrailsConfigSchema.default(DEFAULT_GUARDRAILS_CONFIG),
});
export type PolicyConfig = z.infer<typeof PolicyConfigSchema>;

export const ExternalExecutorKindSchema = z.enum(["a2a", "agui", "rest", "cli", "acp"]);
export type ExternalExecutorKind = z.infer<typeof ExternalExecutorKindSchema>;

export const RestPresetSchema = z.enum(["agno", "mastra", "dify", "generic"]);
export type RestPreset = z.infer<typeof RestPresetSchema>;

export const CliPresetSchema = z.enum(["generic", "antigravity", "claude", "codex", "kimi"]);
export type CliPreset = z.infer<typeof CliPresetSchema>;

const EXTERNAL_AGENT_SLUG = /^[A-Za-z0-9._-]{1,128}$/;

export const ExternalEndpointConfigSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).optional(),
    kind: ExternalExecutorKindSchema,
    enabled: z.boolean().default(true),
    urlTemplate: z.string().min(1).optional(),
    agentIds: z.array(z.string().regex(EXTERNAL_AGENT_SLUG)).default([]),
    preset: RestPresetSchema.optional(),
    cliPreset: CliPresetSchema.optional(),
    // SECURITY: Never store raw secrets in external-agents.yaml — reference OS Keychain by logical name.
    credentialRef: z.string().min(1).optional(),
    syncTimeoutSec: z.number().int().positive().max(3600).default(300),
    asyncTimeoutSec: z.number().int().positive().max(86_400).optional(),
    sendFullHistory: z.boolean().default(true),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    workingDir: z.string().min(1).optional(),
    description: z.string().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.kind === "a2a" || val.kind === "agui") {
      if (!val.urlTemplate || !val.urlTemplate.includes("{agentId}")) {
        ctx.addIssue({
          code: "custom",
          path: ["urlTemplate"],
          message: "urlTemplate must include '{agentId}' for a2a/agui endpoints",
        });
      }
      if (val.agentIds.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["agentIds"],
          message: "agentIds must contain at least one agent ID",
        });
      }
    } else if (val.kind === "rest") {
      if (!val.urlTemplate) {
        ctx.addIssue({
          code: "custom",
          path: ["urlTemplate"],
          message: "urlTemplate (base URL or endpoint URL) is required for rest endpoints",
        });
      }
    } else if (val.kind === "cli") {
      if (!val.command?.trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["command"],
          message: "command is required for cli endpoints",
        });
      }
    }
  });
export type ExternalEndpointConfig = z.infer<typeof ExternalEndpointConfigSchema>;

export interface DiscoveredExternalAgentSkill {
  id: string;
  name: string;
  description?: string;
  tags?: string[];
  examples?: string[];
}

export interface DiscoveredExternalAgent {
  key: string; // ext:<endpointId>:<agentId>
  endpointId: string;
  endpointName: string;
  id: string;
  executorKind: ExternalExecutorKind;
  name: string;
  description?: string;
  version?: string;
  discoveryUrl?: string;
  endpoint: string;
  capabilities: {
    streaming: boolean;
    asyncTasks: boolean;
    hitl: boolean;
    resume: boolean;
    pushNotifications?: boolean;
    extendedAgentCard?: boolean;
  };
  skills?: DiscoveredExternalAgentSkill[];
  protocolVersion?: string;
  documentationUrl?: string;
  raw?: unknown;
}

export interface ExternalEndpointHealth {
  endpointId: string;
  kind: ExternalExecutorKind;
  status: "connected" | "error" | "idle" | "disabled";
  agentCount: number;
  lastError?: string;
  updatedAt: string;
}

export const EXTERNAL_AGENT_PREFIX = "ext:";

export function makeExternalAgentKey(endpointId: string, agentId: string): string {
  return `${EXTERNAL_AGENT_PREFIX}${endpointId}:${agentId}`;
}

export function parseExternalAgentKey(key: string): { endpointId: string; agentId: string } | null {
  if (!key.startsWith(EXTERNAL_AGENT_PREFIX)) return null;
  const rest = key.slice(EXTERNAL_AGENT_PREFIX.length);
  const idx = rest.indexOf(":");
  if (idx <= 0 || idx === rest.length - 1) return null;
  return { endpointId: rest.slice(0, idx), agentId: rest.slice(idx + 1) };
}

export interface WorkspaceLoadError {
  path: string;
  message: string;
}

export const SshHostConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  enabled: z.boolean().default(true),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(22),
  credentialRef: z.string().min(1),
  knownHostFingerprint: z.string().min(1).nullable().optional(),
  loginShell: z.boolean().default(true),
  sftpEnabled: z.boolean().default(false),
  commandAllow: z.array(z.string()).default([]),
  commandDeny: z.array(z.string()).default([]),
});
export type SshHostConfig = z.infer<typeof SshHostConfigSchema>;

export const DataSourceKindSchema = z.enum(["database"]);
export type DataSourceKind = z.infer<typeof DataSourceKindSchema>;

export const DatabaseProviderSchema = z.enum(["postgres", "mysql", "mariadb", "sqlite"]);
export type DatabaseProvider = z.infer<typeof DatabaseProviderSchema>;

export const DataSourceConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  enabled: z.boolean().default(true),
  kind: DataSourceKindSchema.default("database"),
  provider: DatabaseProviderSchema,
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  database: z.string().min(1),
  credentialRef: z.string().optional(),
  ssl: z.boolean().default(false),
  readOnly: z.boolean().default(true),
  tableAllowlist: z.array(z.string()).default([]),
  tableDenylist: z.array(z.string()).default([]),
  maxRows: z.number().int().min(1).max(5_000_000).default(500_000),
  timeoutSec: z.number().int().min(1).max(600).default(60),
});
export type DataSourceConfig = z.infer<typeof DataSourceConfigSchema>;

export interface WorkspaceSnapshot {
  readonly rootDir: string;
  readonly loadedAt: string;
  readonly agents: ReadonlyMap<string, AgentDefinition>;
  readonly teams: ReadonlyMap<string, TeamDefinition>;
  readonly skills: ReadonlyMap<string, SkillDefinition>;
  readonly kbs: ReadonlyMap<string, KbDefinition>;
  readonly mcpServers: ReadonlyMap<string, McpServerConfig>;
  readonly toolGroups: ReadonlyMap<string, ToolGroupConfig>;
  readonly externalEndpoints: ReadonlyMap<string, ExternalEndpointConfig>;
  readonly schedules: ReadonlyMap<string, ScheduleConfig>;
  readonly sshHosts: ReadonlyMap<string, SshHostConfig>;
  readonly dataSources: ReadonlyMap<string, DataSourceConfig>;
  readonly policies: PolicyConfig;
  readonly errors: readonly WorkspaceLoadError[];
}
