import type {
  AgentDefinition,
  AuthStatusResponse,
  ConfigEntrySpec,
  ConfigKey,
  ConfigValues,
  CreateCredentialRequest,
  DataSourceConfig,
  DiscoveredExternalAgent,
  ExternalEndpointConfig,
  ExternalEndpointHealth,
  GuardrailsConfig,
  InteractionRecord,
  KbDefinition,
  LlmApiProtocol,
  McpServerConfig,
  MessageAttachment,
  PrivacyPresetSpec,
  PrivacyRuleConfig,
  PrivacyScope,
  PublicCredentialRecord,
  PublicUserRecord,
  RunEventRecord,
  RunRecord,
  ScheduleConfig,
  SecurityCheckpointId,
  SecurityNodeKind,
  SecurityStage,
  SessionRecord,
  SkillDefinition,
  SshHostConfig,
  TaskRecord,
  TeamDefinition,
  ToolGroupConfig,
  UpdateCredentialRequest,
  UserRole,
  WorkspaceLoadError,
} from "@nango/shared";

export interface MemoryFileDto {
  target: "user" | "memory";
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

export interface McpSkillDto {
  uri: string;
  name: string;
  description: string;
  version: string;
  frontmatter: Record<string, unknown>;
  dynamic: boolean;
  files: Array<{ path: string; uri: string; size: number; digest: string }>;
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

export interface SkillImportResultDto {
  imported: Array<{ id: string; name: string; fileCount: number }>;
  skipped: string[];
  conflicts: Array<{
    id: string;
    name: string;
    existingVersion?: string;
    incomingVersion?: string;
  }>;
  stagingId?: string;
}

export type WorkspaceAgentDto = AgentDefinition & { usable?: boolean };

export function isUsableBuiltinAgent(agent: WorkspaceAgentDto): boolean {
  return agent.usable !== false && Boolean(agent.credentialId?.trim() && agent.model?.trim());
}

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

export interface KbFileDto {
  path: string;
  encoding: "utf8" | "base64";
  content: string;
  mimeType: string;
  size: number;
}

export interface KbImportResultDto {
  imported: { id: string; name: string; fileCount: number } | null;
  conflict?: {
    id: string;
    name: string;
    existingVersion?: string;
    incomingVersion?: string;
  };
  stagingId?: string;
}

export interface TaskBoardItem {
  task: TaskRecord;
  runs: RunRecord[];
  pendingInteractions: InteractionRecord[];
}

const TOKEN_KEY = "nango_ws_token";
const LAST_USER_KEY = "nango_last_user";

export function getStoredToken(): string | null {
  return sessionStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string | null): void {
  if (token) sessionStorage.setItem(TOKEN_KEY, token);
  else sessionStorage.removeItem(TOKEN_KEY);
}

export function getBlobRawUrl(blobPath: string, mimeType: string): string {
  return `/api/blobs/raw?path=${encodeURIComponent(blobPath)}&mime=${encodeURIComponent(mimeType)}`;
}

export function getLastUsername(): string | null {
  try {
    return localStorage.getItem(LAST_USER_KEY);
  } catch {
    return null;
  }
}

export function setLastUsername(name: string | undefined): void {
  const clean = name?.trim();
  if (!clean) return;
  try {
    localStorage.setItem(LAST_USER_KEY, clean);
  } catch {
    // Ignore storage quota / private-mode restrictions.
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getStoredToken();
  const res = await fetch(path, {
    credentials: "include",
    ...init,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error ?? `Request failed (${res.status})`);
  }
  return data;
}

export interface AgentPromptPreviewBlock {
  id: string;
  slot: string;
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

export const api = {
  authStatus: () => request<AuthStatusResponse>("/api/auth/status"),
  authSetup: async (email: string, displayName: string, password: string) => {
    const res = await request<{
      ok: boolean;
      token: string;
      user: PublicUserRecord;
      displayName?: string;
    }>("/api/auth/setup", {
      method: "POST",
      body: JSON.stringify({ email, displayName, password }),
    });
    setStoredToken(res.token);
    setLastUsername(res.user.email);
    return res;
  },
  authLogin: async (email: string, password: string) => {
    const res = await request<{
      ok: boolean;
      token: string;
      user: PublicUserRecord;
      displayName?: string;
      mustChangePassword?: boolean;
    }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    setStoredToken(res.token);
    setLastUsername(res.user.email);
    return res;
  },
  authChangePassword: async (currentPassword: string, newPassword: string) => {
    const res = await request<{ ok: boolean; token: string; user: PublicUserRecord }>(
      "/api/auth/change-password",
      {
        method: "POST",
        body: JSON.stringify({ currentPassword, newPassword }),
      },
    );
    setStoredToken(res.token);
    return res;
  },
  authIssueWsTicket: () =>
    request<{ ticket: string; expiresInSec: number }>("/api/auth/ws-ticket", { method: "POST" }),
  authLogout: async () => {
    await request<{ ok: boolean }>("/api/auth/logout", { method: "POST" });
    setStoredToken(null);
  },
  listUsers: () => request<{ items: PublicUserRecord[] }>("/api/auth/users"),
  createUser: (data: {
    email: string;
    displayName: string;
    tempPassword: string;
    role?: UserRole;
  }) =>
    request<{ item: PublicUserRecord }>("/api/auth/users", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  updateUser: (
    userId: string,
    data: { displayName?: string; role?: UserRole; disabled?: boolean },
  ) =>
    request<{ item: PublicUserRecord }>(`/api/auth/users/${encodeURIComponent(userId)}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  resetUserPassword: (userId: string, tempPassword: string) =>
    request<{ item: PublicUserRecord }>(
      `/api/auth/users/${encodeURIComponent(userId)}/reset-password`,
      {
        method: "POST",
        body: JSON.stringify({ tempPassword }),
      },
    ),
  deleteUser: (userId: string) =>
    request<{ ok: boolean }>(`/api/auth/users/${encodeURIComponent(userId)}`, {
      method: "DELETE",
    }),
  getWorkspace: () => request<WorkspaceDto>("/api/workspace"),
  reloadWorkspace: () =>
    request<{ ok: boolean; loadedAt: string }>("/api/workspace/reload", { method: "POST" }),
  saveAgent: (id: string, data: Record<string, unknown>) =>
    request<{ item: AgentDefinition }>(`/api/workspace/agents/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
  deleteAgent: (id: string) =>
    request<{ ok: boolean }>(`/api/workspace/agents/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  getAgentPromptPreview: (id: string, timezone?: string, phase?: string) => {
    const params = new URLSearchParams();
    if (timezone) params.set("timezone", timezone);
    if (phase) params.set("phase", phase);
    const qs = params.toString() ? `?${params.toString()}` : "";
    return request<AgentPromptPreviewDto>(
      `/api/agents/${encodeURIComponent(id)}/prompt-preview${qs}`,
    );
  },
  saveExternalEndpoint: (id: string, data: Record<string, unknown>) =>
    request<{ item: ExternalEndpointConfig }>(
      `/api/workspace/external-endpoints/${encodeURIComponent(id)}`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      },
    ),
  deleteExternalEndpoint: (id: string) =>
    request<{ ok: boolean }>(`/api/workspace/external-endpoints/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  getExternalAgents: () =>
    request<{ agents: DiscoveredExternalAgent[]; health: ExternalEndpointHealth[] }>(
      "/api/external-agents",
    ),
  discoverExternalAgents: (endpointId?: string) =>
    request<{ agents: DiscoveredExternalAgent[]; health: ExternalEndpointHealth[] }>(
      "/api/external-agents/discover",
      {
        method: "POST",
        body: JSON.stringify(endpointId ? { endpointId } : {}),
      },
    ),
  saveSkill: (id: string, data: Record<string, unknown>) =>
    request<{ item: SkillDefinition }>(`/api/workspace/skills/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
  deleteSkill: (id: string) =>
    request<{ ok: boolean }>(`/api/workspace/skills/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  readSkillFile: (id: string, path: string) =>
    request<{ file: SkillFileDto }>(
      `/api/workspace/skills/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
    ),
  writeSkillFile: (id: string, path: string, content: string) =>
    request<{ ok: boolean }>(`/api/workspace/skills/${encodeURIComponent(id)}/file`, {
      method: "PUT",
      body: JSON.stringify({ path, content }),
    }),
  renameSkillFile: (id: string, fromPath: string, toPath: string) =>
    request<{ ok: boolean }>(`/api/workspace/skills/${encodeURIComponent(id)}/file/rename`, {
      method: "POST",
      body: JSON.stringify({ fromPath, toPath }),
    }),
  deleteSkillFile: (id: string, path: string) =>
    request<{ ok: boolean }>(
      `/api/workspace/skills/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
      { method: "DELETE" },
    ),
  importSkillsLocal: (
    files: Array<{ path: string; content: string; encoding?: "utf8" | "base64" }>,
    conflictResolution: "ask" | "overwrite" | "skip" | "rename" = "ask",
  ) =>
    request<SkillImportResultDto>("/api/workspace/skills/import/local", {
      method: "POST",
      body: JSON.stringify({ files, conflictResolution }),
    }),
  importSkillsGitHub: (
    url: string,
    conflictResolution: "ask" | "overwrite" | "skip" | "rename" = "ask",
  ) =>
    request<SkillImportResultDto>("/api/workspace/skills/import/github", {
      method: "POST",
      body: JSON.stringify({ url, conflictResolution }),
    }),
  importSkillsNpx: (
    command: string,
    conflictResolution: "ask" | "overwrite" | "skip" | "rename" = "ask",
  ) =>
    request<SkillImportResultDto>("/api/workspace/skills/import/npx", {
      method: "POST",
      body: JSON.stringify({ command, conflictResolution }),
    }),
  commitSkillImport: (stagingId: string, resolution: "overwrite" | "skip" | "rename") =>
    request<SkillImportResultDto>("/api/workspace/skills/import/commit", {
      method: "POST",
      body: JSON.stringify({ stagingId, resolution }),
    }),
  saveKb: (
    id: string,
    data: {
      name?: string;
      description?: string;
      version?: string;
      enabled?: boolean;
      body?: string;
    },
  ) =>
    request<{ item: KbDefinition | null }>(`/api/workspace/kb/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
  deleteKb: (id: string) =>
    request<{ ok: boolean }>(`/api/workspace/kb/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  readKbFile: (id: string, path: string) =>
    request<{ file: KbFileDto }>(
      `/api/workspace/kb/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
    ),
  writeKbFile: (id: string, path: string, content: string, encoding: "utf8" | "base64" = "utf8") =>
    request<{ ok: boolean; path: string; size: number }>(
      `/api/workspace/kb/${encodeURIComponent(id)}/file`,
      {
        method: "PUT",
        body: JSON.stringify({ path, content, encoding }),
      },
    ),
  renameKbFile: (id: string, fromPath: string, toPath: string) =>
    request<{ ok: boolean }>(`/api/workspace/kb/${encodeURIComponent(id)}/file/rename`, {
      method: "POST",
      body: JSON.stringify({ fromPath, toPath }),
    }),
  deleteKbFile: (id: string, path: string) =>
    request<{ ok: boolean }>(
      `/api/workspace/kb/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
      { method: "DELETE" },
    ),
  importKbLocal: (
    files: Array<{ path: string; content: string; encoding?: "utf8" | "base64" }>,
    conflictResolution: "ask" | "overwrite" | "rename" = "ask",
  ) =>
    request<KbImportResultDto>("/api/workspace/kb/import/local", {
      method: "POST",
      body: JSON.stringify({ files, conflictResolution }),
    }),
  importKbGitHub: (url: string, conflictResolution: "ask" | "overwrite" | "rename" = "ask") =>
    request<KbImportResultDto>("/api/workspace/kb/import/github", {
      method: "POST",
      body: JSON.stringify({ url, conflictResolution }),
    }),
  commitKbImport: (stagingId: string, resolution: "overwrite" | "rename") =>
    request<KbImportResultDto>("/api/workspace/kb/import/commit", {
      method: "POST",
      body: JSON.stringify({ stagingId, resolution }),
    }),
  importKbFiles: (
    id: string,
    files: Array<{ path: string; content: string; encoding?: "utf8" | "base64" }>,
  ) =>
    request<{ ok: boolean; imported: number; item: KbDefinition | null }>(
      `/api/workspace/kb/${encodeURIComponent(id)}/import`,
      {
        method: "POST",
        body: JSON.stringify({ files }),
      },
    ),
  getKbRawUrl: (id: string, path: string) => {
    const token = getStoredToken();
    const qs = new URLSearchParams({ path });
    if (token) qs.set("token", token);
    return `/api/workspace/kb/${encodeURIComponent(id)}/raw?${qs.toString()}`;
  },
  listSchedules: () => request<{ items: ScheduleDto[] }>("/api/workspace/schedules"),
  saveSchedule: (id: string, data: Partial<Omit<ScheduleConfig, "id">>) =>
    request<{ item: ScheduleDto }>(`/api/workspace/schedules/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
  deleteSchedule: (id: string) =>
    request<{ ok: boolean }>(`/api/workspace/schedules/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  runScheduleNow: (id: string) =>
    request<{ task: TaskRecord }>(`/api/workspace/schedules/${encodeURIComponent(id)}/run`, {
      method: "POST",
    }),
  listScheduleRuns: (id: string) =>
    request<{ items: TaskBoardItem[] }>(`/api/workspace/schedules/${encodeURIComponent(id)}/runs`),
  deleteMcpServer: (id: string) =>
    request<{ ok: boolean }>(`/api/workspace/mcp/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  getMcpHealth: () => request<{ servers: McpServerHealthDto[] }>("/api/mcp/health"),
  discoverMcpServer: (id: string) =>
    request<{ health: McpServerHealthDto; tools: McpDiscoveredToolDto[] }>(
      `/api/mcp/servers/${encodeURIComponent(id)}/discover`,
      { method: "POST" },
    ),
  discoverAllMcpServers: () =>
    request<{ servers: McpServerHealthDto[] }>("/api/mcp/discover-all", { method: "POST" }),
  discoverToolGroup: (id: string) =>
    request<{
      group: ToolGroupConfig;
      tools: McpDiscoveredToolDto[];
      errors: Array<{ serverId: string; error: string }>;
    }>(`/api/mcp/groups/${encodeURIComponent(id)}/discover`, { method: "POST" }),
  invokeMcpTool: (payload: { serverId: string; toolName: string; args: unknown }) =>
    request<{
      ok: boolean;
      kind?: "result" | "task";
      result: unknown;
      task?: McpTaskDto;
      isError: boolean;
      durationMs: number;
      historyItem?: McpToolHistoryDto;
    }>("/api/mcp/invoke", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  readMcpResource: (serverId: string, uri: string) =>
    request<{ result: unknown }>(
      `/api/mcp/servers/${encodeURIComponent(serverId)}/resources/read`,
      {
        method: "POST",
        body: JSON.stringify({ uri }),
      },
    ),
  getMcpPrompt: (serverId: string, name: string, args?: Record<string, string>) =>
    request<{ result: unknown }>(`/api/mcp/servers/${encodeURIComponent(serverId)}/prompts/get`, {
      method: "POST",
      body: JSON.stringify({ name, args }),
    }),
  listMcpTasks: (serverId: string) =>
    request<{ tasks: McpTaskDto[] }>(`/api/mcp/servers/${encodeURIComponent(serverId)}/tasks`),
  getMcpTask: (serverId: string, taskId: string) =>
    request<{ task: McpTaskDto }>(
      `/api/mcp/servers/${encodeURIComponent(serverId)}/tasks/${encodeURIComponent(taskId)}`,
    ),
  updateMcpTask: (serverId: string, taskId: string, inputResponses: Record<string, unknown>) =>
    request<{ task: McpTaskDto }>(
      `/api/mcp/servers/${encodeURIComponent(serverId)}/tasks/${encodeURIComponent(taskId)}/update`,
      {
        method: "POST",
        body: JSON.stringify({ inputResponses }),
      },
    ),
  cancelMcpTask: (serverId: string, taskId: string) =>
    request<{ task: McpTaskDto }>(
      `/api/mcp/servers/${encodeURIComponent(serverId)}/tasks/${encodeURIComponent(taskId)}/cancel`,
      { method: "POST" },
    ),
  listMcpSkills: (serverId: string) =>
    request<McpSkillListingDto>(`/api/mcp/servers/${encodeURIComponent(serverId)}/skills`),
  readMcpSkillFile: (serverId: string, skillUri: string, path?: string) =>
    request<McpSkillFileReadDto>(`/api/mcp/servers/${encodeURIComponent(serverId)}/skills/read`, {
      method: "POST",
      body: JSON.stringify({ skillUri, path }),
    }),
  installMcpSkill: (
    serverId: string,
    skillUri: string,
    conflictResolution: "ask" | "overwrite" | "skip" | "rename" = "ask",
  ) =>
    request<SkillImportResultDto>(
      `/api/mcp/servers/${encodeURIComponent(serverId)}/skills/install`,
      {
        method: "POST",
        body: JSON.stringify({ skillUri, conflictResolution }),
      },
    ),
  saveToolGroup: (id: string, data: Omit<ToolGroupConfig, "id">) =>
    request<{ item: ToolGroupConfig }>(`/api/workspace/mcp-groups/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
  deleteToolGroup: (id: string) =>
    request<{ ok: boolean }>(`/api/workspace/mcp-groups/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  listMcpHistory: (serverId: string, toolName: string) =>
    request<{ items: McpToolHistoryDto[] }>(
      `/api/mcp/history?serverId=${encodeURIComponent(serverId)}&toolName=${encodeURIComponent(toolName)}`,
    ),
  toggleMcpHistoryPin: (id: string) =>
    request<{ id: string; pinned: boolean }>(`/api/mcp/history/${encodeURIComponent(id)}/pin`, {
      method: "PATCH",
    }),
  updateMcpHistory: (
    id: string,
    payload: { result: unknown; isError: boolean; durationMs: number },
  ) =>
    request<{ ok: boolean }>(`/api/mcp/history/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteMcpHistory: (id: string) =>
    request<{ ok: boolean }>(`/api/mcp/history/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  saveMcpServer: (id: string, data: Record<string, unknown>) =>
    request<{ item: McpServerConfig }>(`/api/workspace/mcp/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
  getBoard: (sessionId?: string) =>
    request<{ items: TaskBoardItem[] }>(
      sessionId ? `/api/board?sessionId=${encodeURIComponent(sessionId)}` : "/api/board",
    ),
  listSessions: (limit = 50, agentId?: string) => {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (agentId) qs.set("agentId", agentId);
    return request<{ items: SessionRecord[] }>(`/api/sessions?${qs.toString()}`);
  },
  getSessionEvents: (sessionId: string, afterEventId?: string | null) => {
    const qs = afterEventId ? `?afterEventId=${encodeURIComponent(afterEventId)}` : "";
    return request<{
      session: SessionRecord;
      events: Array<RunEventRecord & { taskId: string }>;
      lastEventId?: string | null;
      activeTaskId?: string | null;
      pendingInteractions?: InteractionRecord[];
    }>(`/api/sessions/${encodeURIComponent(sessionId)}/events${qs}`);
  },
  updateSession: (
    sessionId: string,
    patch: { title?: string | null; pinned?: boolean; activeAgentId?: string },
  ) =>
    request<{ session: SessionRecord }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteSession: (sessionId: string) =>
    request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    }),
  getBlobText: (path: string) =>
    request<{ content: string }>(`/api/blobs?path=${encodeURIComponent(path)}`),
  uploadImageBlob: async (file: File): Promise<{ attachment: MessageAttachment }> => {
    const token = getStoredToken();
    const form = new FormData();
    form.append("file", file);
    const res = await fetch("/api/blobs", {
      method: "POST",
      credentials: "include",
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
      body: form,
    });
    const data = (await res.json().catch(() => ({}))) as {
      attachment?: MessageAttachment;
      error?: string;
    };
    if (!res.ok || !data.attachment) {
      throw new Error(data.error ?? `Upload failed (${res.status})`);
    }
    return { attachment: data.attachment };
  },
  getMemory: () => request<{ user: MemoryFileDto; shared: MemoryFileDto }>("/api/memory"),
  saveMemory: (target: "user" | "memory", content: string) =>
    request<{ ok: boolean; item: MemoryFileDto }>("/api/memory", {
      method: "PUT",
      body: JSON.stringify({ target, content }),
    }),
  getConfig: () =>
    request<{
      values: ConfigValues;
      previousValues: Partial<ConfigValues>;
      defaults: Record<ConfigKey, Omit<ConfigEntrySpec, "key">>;
    }>("/api/config"),
  patchConfig: (updates: Partial<ConfigValues>) =>
    request<{ ok: boolean; values: ConfigValues; previousValues: Partial<ConfigValues> }>(
      "/api/config",
      {
        method: "PATCH",
        body: JSON.stringify(updates),
      },
    ),
  listCredentials: () => request<{ items: PublicCredentialRecord[] }>("/api/credentials"),
  createCredential: (payload: CreateCredentialRequest) =>
    request<{ item: PublicCredentialRecord }>("/api/credentials", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateCredential: (id: string, payload: UpdateCredentialRequest) =>
    request<{ item: PublicCredentialRecord }>(`/api/credentials/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  fetchCredentialModels: (idOrName: string) =>
    request<{ ok: boolean; models: string[]; error?: string }>(
      `/api/credentials/${encodeURIComponent(idOrName)}/models`,
    ),
  deleteCredential: (id: string) =>
    request<{ ok: boolean }>(`/api/credentials/${encodeURIComponent(id)}`, { method: "DELETE" }),
  unlockCredentials: (password: string) =>
    request<{ secrets: Record<string, Record<string, string>>; ttlSec: number }>(
      "/api/credentials/unlock",
      {
        method: "POST",
        body: JSON.stringify({ password }),
      },
    ),
  probeCredential: (payload: {
    baseUrl: string;
    secret?: string;
    provider?: string;
    apiProtocol?: LlmApiProtocol;
  }) =>
    request<{ ok: boolean; models: string[]; error?: string }>("/api/credentials/probe", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  listSshHosts: () => request<{ items: SshHostConfig[] }>("/api/workspace/ssh-hosts"),
  saveSshHost: (id: string, body: Partial<Omit<SshHostConfig, "id">>) =>
    request<{ item: SshHostConfig }>(`/api/workspace/ssh-hosts/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteSshHost: (id: string) =>
    request<{ ok: boolean }>(`/api/workspace/ssh-hosts/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  verifySshHost: (body: {
    host: string;
    port: number;
    credentialRef: string;
    knownHostFingerprint?: string | null;
  }) =>
    request<SshVerifyResultDto>("/api/ssh-hosts/verify", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  listDataSources: () => request<{ items: DataSourceConfig[] }>("/api/workspace/data-sources"),
  saveDataSource: (id: string, body: Partial<Omit<DataSourceConfig, "id">>) =>
    request<{ item: DataSourceConfig }>(`/api/workspace/data-sources/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteDataSource: (id: string) =>
    request<{ ok: boolean }>(`/api/workspace/data-sources/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  testDataSource: (body: Partial<DataSourceConfig>) =>
    request<DataSourceTestResultDto>("/api/data-sources/test", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getDataSourceTablesSnapshot: (id: string) =>
    request<{ tables: string[]; fetchedAt: string | null }>(
      `/api/data-sources/${encodeURIComponent(id)}/tables`,
    ),
  fetchDataSourceTables: (body: Partial<DataSourceConfig>) =>
    request<{ tables: string[]; fetchedAt: string }>("/api/data-sources/tables", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getSecurityMap: () => request<SecurityMapDto>("/api/security/map"),
  listSecurityAudit: (filter?: {
    nodeId?: SecurityCheckpointId;
    action?: string;
    userId?: string;
    since?: string;
    limit?: number;
  }) => {
    const params = new URLSearchParams();
    if (filter?.nodeId) params.set("nodeId", filter.nodeId);
    if (filter?.action) params.set("action", filter.action);
    if (filter?.userId) params.set("userId", filter.userId);
    if (filter?.since) params.set("since", filter.since);
    if (filter?.limit) params.set("limit", String(filter.limit));
    const qs = params.toString();
    return request<SecurityAuditResponseDto>(`/api/security/audit${qs ? `?${qs}` : ""}`);
  },
  getSecurityGuardrails: () => request<SecurityGuardrailsDto>("/api/security/guardrails"),
  saveSecurityGuardrails: (guardrails: GuardrailsConfig, version: string) =>
    request<{ guardrails: GuardrailsConfig; version: string }>("/api/security/guardrails", {
      method: "PUT",
      body: JSON.stringify({ guardrails, version }),
    }),
  testPrivacyRules: (body: {
    sampleText: string;
    rule?: PrivacyRuleConfig;
    rules?: PrivacyRuleConfig[];
    scope?: PrivacyScope;
  }) =>
    request<PrivacyTestResultDto>("/api/security/privacy/test", {
      method: "POST",
      body: JSON.stringify(body),
    }),
};

export interface SecurityMapNodeDto {
  id: SecurityCheckpointId;
  stage: SecurityStage;
  kind: SecurityNodeKind;
  title: string;
  description: string;
  owner: string;
  planned: boolean;
  configKeys?: readonly string[];
  linkedSettings?: readonly string[];
  enabled: boolean;
  status: "implemented" | "planned";
  summary: string;
  guards: string[];
  hits24h: number;
}

export interface SecurityMapDto {
  nodes: SecurityMapNodeDto[];
  totals: {
    total: number;
    alwaysOn: number;
    configurable: number;
    platform: number;
    planned: number;
    hits24h: number;
  };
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
