// File-first workspace asset contracts for ~/Nango/space/.
import { z } from "zod";

export const DEFAULT_NANGO_HOME_DIR_NAME = "Nango";
export const DEFAULT_SPACE_SUBDIR = "space";
export const DEFAULT_DATA_SUBDIR = "data";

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
  group: z.string().optional(),
  role: AgentRoleSchema.default("specialist"),
  description: z.string().optional(),
  model: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  credentialId: z.string().min(1).optional(),
  strategy: z.enum(["react", "plan_execute", "router", "supervisor"]).default("react"),
  temperature: z.number().min(0).max(2).default(0.3),
  maxSteps: z.number().int().positive().max(200).default(30),
  allowedTools: z.array(z.string()).optional(),
  deniedTools: z.array(z.string()).optional(),
  allowWrites: z.boolean().default(false),
  approvalMode: z.enum(["auto", "never"]).default("auto"),
  mcpServers: z.array(z.string()).default([]),
  toolGroups: z.array(z.string()).default([]),
  toolDiscoveryMode: z.enum(["direct", "smart"]).default("direct"),
  skills: z.array(z.string()).default([]),
  systemPrompt: z.string().default(""),
  sourcePath: z.string(),
});
export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;

export const TeamDefinitionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  mode: z.enum(["supervisor", "plan_execute", "router"]).default("supervisor"),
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
});
export type PolicyConfig = z.infer<typeof PolicyConfigSchema>;

export interface WorkspaceLoadError {
  path: string;
  message: string;
}

export interface WorkspaceSnapshot {
  readonly rootDir: string;
  readonly loadedAt: string;
  readonly agents: ReadonlyMap<string, AgentDefinition>;
  readonly teams: ReadonlyMap<string, TeamDefinition>;
  readonly skills: ReadonlyMap<string, SkillDefinition>;
  readonly mcpServers: ReadonlyMap<string, McpServerConfig>;
  readonly toolGroups: ReadonlyMap<string, ToolGroupConfig>;
  readonly policies: PolicyConfig;
  readonly errors: readonly WorkspaceLoadError[];
}
