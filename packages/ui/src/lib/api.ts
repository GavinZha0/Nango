import type {
  AgentDefinition,
  AuthStatusResponse,
  InteractionRecord,
  McpServerConfig,
  RunRecord,
  SkillDefinition,
  TaskRecord,
  TeamDefinition,
  WorkspaceLoadError,
} from "@nango/shared";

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

export function getStoredToken(): string | null {
  return sessionStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string | null): void {
  if (token) sessionStorage.setItem(TOKEN_KEY, token);
  else sessionStorage.removeItem(TOKEN_KEY);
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
    return res;
  },
  authLogout: async () => {
    await request<{ ok: boolean }>("/api/auth/logout", { method: "POST" });
    setStoredToken(null);
  },
  getWorkspace: () => request<WorkspaceDto>("/api/workspace"),
  reloadWorkspace: () =>
    request<{ ok: boolean; loadedAt: string }>("/api/workspace/reload", { method: "POST" }),
  getBoard: (sessionId?: string) =>
    request<{ items: TaskBoardItem[] }>(
      sessionId ? `/api/board?sessionId=${encodeURIComponent(sessionId)}` : "/api/board",
    ),
};
