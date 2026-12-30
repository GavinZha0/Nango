// Shared HTTP API request/response DTOs imported by both runtime/domains and @nango/ui.
import type { InteractionRecord, RunRecord, TaskRecord } from "./contracts.js";
import type { PromptBlockSlot } from "./extensions.js";
import type { GuardrailsConfig, PrivacyPresetSpec } from "./guardrails.js";
import type { PublicUserRecord, UserRole } from "./protocol.js";
import type { SecurityCheckpointId, SecurityNodeSpec } from "./security-map.js";
import type {
  AgentDefinition,
  DataSourceConfig,
  ExternalEndpointConfig,
  KbDefinition,
  McpServerConfig,
  PolicyConfig,
  ScheduleConfig,
  SkillDefinition,
  SshHostConfig,
  TeamDefinition,
  ToolGroupConfig,
  WorkspaceLoadError,
} from "./workspace.js";

export type MemoryTarget = "user" | "memory";

export interface MemoryFileDto {
  target: MemoryTarget;
  relPath: string;
  content: string;
  chars: number;
  budget: number;
  entries: string[];
}

export interface McpPromptArgDto {
  name: string;
  description?: string;
  required?: boolean;
}

export interface McpServerHealthDto {
  serverId: string;
  transport: McpServerConfig["transport"];
  status: "connected" | "error" | "idle";
  toolCount: number;
  serverName?: string;
  serverVersion?: string;
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  supportsTasks?: boolean;
  supportsSkills?: boolean;
  skillCount?: number;
  instructions?: string;
  prompts?: Array<{ name: string; description?: string; arguments?: McpPromptArgDto[] }>;
  resources?: Array<{ uri: string; name?: string; description?: string; mimeType?: string }>;
  resourceTemplates?: Array<{
    uriTemplate: string;
    name?: string;
    description?: string;
    mimeType?: string;
  }>;
  lastError?: string;
  updatedAt: string;
}

export interface McpTaskDto {
  taskId: string;
  toolName?: string;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled" | string;
  statusMessage?: string;
  createdAt?: string;
  lastUpdatedAt?: string;
  pollIntervalMs?: number;
  latest?: Record<string, unknown>;
  snapshots?: {
    initial?: unknown;
    firstStatus?: unknown;
    final?: unknown;
  };
  inputRequests?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

export interface McpDiscoveredToolDto {
  name: string;
  rawName: string;
  serverId?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  isWrite?: boolean;
  riskLevel?: "low" | "high";
  taskSupport?: "optional" | "required" | "forbidden";
}

export interface McpToolHistoryDto {
  id: string;
  serverId: string;
  toolName: string;
  args: unknown;
  result: unknown;
  isError: boolean;
  durationMs: number;
  pinned: boolean;
  createdAt: string;
}

export interface McpSkillFileEntryDto {
  path: string;
  uri: string;
  size: number;
  digest: string;
}

export interface McpSkillDto {
  uri: string;
  name: string;
  description: string;
  version: string;
  frontmatter: Record<string, unknown>;
  dynamic: boolean;
  files: McpSkillFileEntryDto[];
}

export interface McpSkillListingDto {
  supported: boolean;
  skills: McpSkillDto[];
  invalid: Array<{ index: number; uri?: string; reason: string }>;
  ttlMs?: number;
  cacheScope?: string;
}

export type McpSkillFileReadDto =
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

export interface SkillFileDto {
  path: string;
  encoding: "utf8" | "base64";
  content: string;
  size: number;
}

export interface SkillImportConflictDto {
  id: string;
  name: string;
  existingVersion?: string;
  incomingVersion?: string;
}

export interface SkillImportResultDto {
  imported: Array<{ id: string; name: string; fileCount: number }>;
  skipped: string[];
  conflicts: SkillImportConflictDto[];
  stagingId?: string;
}

export interface KbFileDto {
  path: string;
  encoding: "utf8" | "base64";
  content: string;
  mimeType: string;
  size: number;
}

export interface KbImportResultDto {
  imported: { id: string; name: string; fileCount: number } | null;
  conflict?: SkillImportConflictDto;
  stagingId?: string;
}

export type WorkspaceAgentDto = AgentDefinition & { usable?: boolean };

export interface WorkspaceDto {
  rootDir: string;
  loadedAt: string;
  agents: WorkspaceAgentDto[];
  teams: TeamDefinition[];
  skills: SkillDefinition[];
  kbs: KbDefinition[];
  mcpServers: McpServerConfig[];
  toolGroups: ToolGroupConfig[];
  externalEndpoints: ExternalEndpointConfig[];
  schedules: ScheduleConfig[];
  sshHosts: SshHostConfig[];
  dataSources: DataSourceConfig[];
  policies?: PolicyConfig;
  errors: WorkspaceLoadError[];
}

export interface DataSourceTestResultDto {
  ok: boolean;
  latencyMs: number;
  tableCount?: number;
  error?: string;
}

export interface SshVerifyResultDto {
  ok: boolean;
  fingerprint: string | null;
  fingerprintChanged: boolean;
  previousFingerprint: string | null;
  latencyMs: number;
  error?: string;
}

export interface ScheduleDto extends ScheduleConfig {
  lastFiredAt: string | null;
  lastTaskId: string | null;
  lastError: string | null;
  nextRunAt: string | null;
}

export interface TaskBoardItem {
  task: TaskRecord;
  runs: RunRecord[];
  pendingInteractions: InteractionRecord[];
}

export interface AgentPromptPreviewBlock {
  id: string;
  slot: PromptBlockSlot;
  placement: "system" | "turn";
  source: string;
  title?: string;
  chars: number;
  tokenEstimate: number;
  truncated: boolean;
  text: string;
}

export interface AgentPromptPreviewDto {
  agentId: string;
  strategy?: string;
  phase?: string;
  availablePhases?: string[];
  mountedTools: string[];
  system?: string;
  turnContext?: string;
  blocks: AgentPromptPreviewBlock[];
  totalChars: number;
  totalTokenEstimate: number;
}

export interface SecurityMapNodeDto extends SecurityNodeSpec {
  enabled: boolean;
  status: "implemented" | "planned";
  summary: string;
  guards: string[];
  hits24h: number;
}

export interface SecurityMapTotalsDto {
  total: number;
  alwaysOn: number;
  configurable: number;
  platform: number;
  planned: number;
  hits24h: number;
}

export interface SecurityMapDto {
  nodes: SecurityMapNodeDto[];
  totals: SecurityMapTotalsDto;
  role: UserRole;
  readOnly: boolean;
}

export interface SecurityAuditEventDto {
  id: string;
  createdAt: string;
  eventType: "policy.denied" | "interaction.requested" | "guardrail.hit";
  nodeId: SecurityCheckpointId;
  action: string;
  ruleOrGuard: string | null;
  toolName: string | null;
  summary: string;
  userId: string;
  sessionId: string;
  sessionTitle: string | null;
  taskId: string;
  agentId: string;
}

export interface SecurityAuditResponseDto {
  events: SecurityAuditEventDto[];
  role: UserRole;
  readOnly: boolean;
}

export interface SecurityGuardrailsDto {
  guardrails: GuardrailsConfig;
  version: string;
  presets: readonly PrivacyPresetSpec[];
  role: UserRole;
  readOnly: boolean;
}

export interface PrivacyTestResultDto {
  maskedText: string;
  blocked: boolean;
  blockReason?: string;
  matches: Array<{
    ruleId: string;
    ruleName: string;
    start: number;
    end: number;
    replacement: string;
  }>;
}

export interface AuthSessionResponseDto {
  ok: boolean;
  token: string;
  user: PublicUserRecord;
  displayName?: string;
  mustChangePassword?: boolean;
}

export type AuditLogCategory = "auth" | "resource";
export type AuditLogOutcome = "success" | "failure";

export interface AuditLogRecordDto {
  id: string;
  category: AuditLogCategory;
  action: string;
  actorUserId: string | null;
  actorEmail: string | null;
  actorName: string | null;
  targetType: string | null;
  targetId: string | null;
  outcome: AuditLogOutcome;
  ipAddress: string | null;
  userAgent: string | null;
  detail: string | null;
  createdAt: string;
}

export interface AuditLogListDto {
  items: AuditLogRecordDto[];
  total: number;
  limit: number;
  offset: number;
}
