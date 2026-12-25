import type {
  AgentDefinition,
  AuthStatusResponse,
  ConfigEntrySpec,
  ConfigKey,
  ConfigValues,
  CreateCredentialRequest,
  InteractionRecord,
  LlmApiProtocol,
  McpServerConfig,
  PublicCredentialRecord,
  RunEventRecord,
  RunRecord,
  SessionRecord,
  SkillDefinition,
  TaskRecord,
  TeamDefinition,
  UpdateCredentialRequest,
  WorkspaceLoadError,
} from "@nango/shared";

export interface McpServerHealthDto {
  serverId: string;
  transport: McpServerConfig["transport"];
  status: "connected" | "error" | "idle";
  toolCount: number;
  serverName?: string;
  serverVersion?: string;
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  instructions?: string;
  prompts?: Array<{ name: string; description?: string }>;
  resources?: Array<{ uri: string; name?: string; description?: string; mimeType?: string }>;
  lastError?: string;
  updatedAt: string;
}

export interface McpDiscoveredToolDto {
  name: string;
  rawName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  isWrite?: boolean;
  requiresApproval?: boolean;
  riskLevel?: "low" | "high" | "critical";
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

export interface WorkspaceDto {
  rootDir: string;
  loadedAt: string;
  agents: AgentDefinition[];
  teams: TeamDefinition[];
  skills: SkillDefinition[];
  mcpServers: McpServerConfig[];
  errors: WorkspaceLoadError[];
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
  const res = await fetch(path, {
    credentials: "include",
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error ?? `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
  authStatus: () => request<AuthStatusResponse>("/api/auth/status"),
  authSetup: async (displayName: string, password: string) => {
    const res = await request<{ ok: boolean; token: string; displayName?: string }>(
      "/api/auth/setup",
      {
        method: "POST",
        body: JSON.stringify({ displayName, password }),
      },
    );
    setStoredToken(res.token);
    setLastUsername(res.displayName ?? displayName);
    return res;
  },
  authLogin: async (password: string) => {
    const res = await request<{ ok: boolean; token: string; displayName?: string }>(
      "/api/auth/login",
      {
        method: "POST",
        body: JSON.stringify({ password }),
      },
    );
    setStoredToken(res.token);
    setLastUsername(res.displayName);
    return res;
  },
  authLogout: async () => {
    await request<{ ok: boolean }>("/api/auth/logout", { method: "POST" });
    setStoredToken(null);
  },
  getWorkspace: () => request<WorkspaceDto>("/api/workspace"),
  reloadWorkspace: () =>
    request<{ ok: boolean; loadedAt: string }>("/api/workspace/reload", { method: "POST" }),
  saveAgent: (id: string, data: Record<string, unknown>) =>
    request<{ item: AgentDefinition }>(`/api/workspace/agents/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
  saveSkill: (id: string, data: Record<string, unknown>) =>
    request<{ item: SkillDefinition }>(`/api/workspace/skills/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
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
  invokeMcpTool: (payload: { serverId: string; toolName: string; args: unknown }) =>
    request<{
      ok: boolean;
      result: unknown;
      isError: boolean;
      durationMs: number;
      historyItem?: McpToolHistoryDto;
    }>("/api/mcp/invoke", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  listMcpHistory: (serverId: string, toolName: string) =>
    request<{ items: McpToolHistoryDto[] }>(
      `/api/mcp/history?serverId=${encodeURIComponent(serverId)}&toolName=${encodeURIComponent(toolName)}`,
    ),
  toggleMcpHistoryPin: (id: string) =>
    request<{ id: string; pinned: boolean }>(`/api/mcp/history/${encodeURIComponent(id)}/pin`, {
      method: "PATCH",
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
  listSessions: (limit = 30) => request<{ items: SessionRecord[] }>(`/api/sessions?limit=${limit}`),
  getSessionEvents: (sessionId: string) =>
    request<{ session: SessionRecord; events: Array<RunEventRecord & { taskId: string }> }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/events`,
    ),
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
};
