import type {
  DiscoveredExternalAgent,
  ExternalEndpointHealth,
  UserRole,
  McpServerHealthDto,
  OutboxRecord,
  ScheduleDto,
  TaskBoardItem,
  WorkspaceDto,
} from "@nango/shared";
import { create } from "zustand";
import { api } from "../lib/api";
import { formatRoute, parseRoute, pushRoute } from "../lib/router";

export type NavSection =
  | "canvas"
  | "artifacts"
  | "codeflows"
  | "tasks"
  | "agents"
  | "teams"
  | "skills"
  | "kb"
  | "schedules"
  | "ssh"
  | "datasources"
  | "mcp"
  | "credentials"
  | "users"
  | "audit"
  | "profile"
  | "guardrails"
  | "settings";

export interface CurrentUserInfo {
  userId: string;
  email: string;
  displayName: string;
  role: UserRole;
}

interface WorkbenchState {
  currentUser: CurrentUserInfo | null;
  activeSection: NavSection;
  selectedId: string | null;
  leftOpen: boolean;
  rightOpen: boolean;
  theme: "dark" | "light";
  workspace: WorkspaceDto | null;
  board: TaskBoardItem[];
  notifications: OutboxRecord[];
  schedules: ScheduleDto[];
  mcpHealth: Record<string, McpServerHealthDto>;
  externalAgents: DiscoveredExternalAgent[];
  externalHealth: Record<string, ExternalEndpointHealth>;
  editorDirty: boolean;

  setCurrentUser: (user: CurrentUserInfo | null) => void;
  setEditorDirty: (dirty: boolean) => void;
  setSection: (section: NavSection) => void;
  selectItem: (id: string | null) => void;
  navigate: (path: string) => { path: string; section: NavSection; selectedId: string | null };
  syncFromLocation: () => void;
  toggleLeft: () => void;
  toggleRight: () => void;
  toggleTheme: () => void;
  refreshWorkspace: () => Promise<void>;
  refreshBoard: () => Promise<void>;
  refreshNotifications: () => Promise<void>;
  pushNotification: (item: OutboxRecord) => void;
  markNotificationRead: (id: string) => Promise<void>;
  markAllNotificationsRead: () => Promise<void>;
  clearNotifications: () => void;
  refreshSchedules: () => Promise<void>;
  setMcpHealthList: (servers: McpServerHealthDto[]) => void;
  setMcpServerHealth: (health: McpServerHealthDto) => void;
  refreshMcpHealth: () => Promise<void>;
  discoverAllMcp: () => Promise<void>;
  refreshExternalAgents: () => Promise<void>;
  discoverExternalAgents: (endpointId?: string) => Promise<void>;
}

const initialRoute =
  typeof window !== "undefined"
    ? parseRoute(window.location.pathname)
    : { section: "tasks" as NavSection, selectedId: null };

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  currentUser: null,
  activeSection: initialRoute.section,
  selectedId: initialRoute.selectedId,
  leftOpen: true,
  rightOpen: true,
  theme: "dark",
  workspace: null,
  board: [],
  notifications: [],
  schedules: [],
  mcpHealth: {},
  externalAgents: [],
  externalHealth: {},
  editorDirty: false,

  setCurrentUser: (user) => set({ currentUser: user }),
  setEditorDirty: (dirty) => set({ editorDirty: dirty }),

  setSection: (section) => {
    const prev = get();
    const same = prev.activeSection === section;
    if (!same && prev.editorDirty && typeof window !== "undefined") {
      if (!window.confirm("You have unsaved changes. Discard them?")) return;
    }
    const nextSelected = same ? prev.selectedId : null;
    set({
      activeSection: section,
      leftOpen: same ? !prev.leftOpen : true,
      selectedId: nextSelected,
      ...(same ? {} : { editorDirty: false }),
    });
    if (!same) {
      pushRoute(formatRoute(section, nextSelected));
    }
  },

  selectItem: (id) => {
    const prev = get();
    if (id !== prev.selectedId && prev.editorDirty && typeof window !== "undefined") {
      if (!window.confirm("You have unsaved changes. Discard them?")) return;
    }
    set({ selectedId: id, editorDirty: false });
    pushRoute(formatRoute(prev.activeSection, id));
  },

  navigate: (path) => {
    const normalized = path.startsWith("/") ? path : `/${path}`;
    const parsed = parseRoute(normalized);
    set({
      activeSection: parsed.section,
      selectedId: parsed.selectedId,
      leftOpen: true,
    });
    const canonical = normalized.includes("?")
      ? normalized
      : formatRoute(parsed.section, parsed.selectedId);
    pushRoute(canonical);
    return { path: canonical, ...parsed };
  },

  syncFromLocation: () => {
    if (typeof window === "undefined") return;
    const parsed = parseRoute(window.location.pathname);
    set({
      activeSection: parsed.section,
      selectedId: parsed.selectedId,
    });
  },

  toggleLeft: () => set((s) => ({ leftOpen: !s.leftOpen })),
  toggleRight: () => set((s) => ({ rightOpen: !s.rightOpen })),

  toggleTheme: () => {
    const next = get().theme === "dark" ? "light" : "dark";
    document.documentElement.classList.toggle("dark", next === "dark");
    set({ theme: next });
  },

  refreshWorkspace: async () => {
    const workspace = await api.getWorkspace();
    set({ workspace });
  },

  refreshBoard: async () => {
    const { items } = await api.getBoard();
    set({ board: items });
  },

  refreshNotifications: async () => {
    const { items } = await api.listNotifications({ limit: 50 });
    set({ notifications: items });
  },

  pushNotification: (item) => {
    set((s) => {
      const next = [item, ...s.notifications.filter((n) => n.id !== item.id)].slice(0, 50);
      return { notifications: next };
    });
  },

  markNotificationRead: async (id) => {
    const now = new Date().toISOString();
    set((s) => ({
      notifications: s.notifications.map((n) =>
        n.id === id ? { ...n, readAt: n.readAt ?? now } : n,
      ),
    }));
    const { item } = await api.markNotificationRead(id);
    set((s) => ({
      notifications: s.notifications.map((n) => (n.id === id ? item : n)),
    }));
  },

  markAllNotificationsRead: async () => {
    const now = new Date().toISOString();
    set((s) => ({
      notifications: s.notifications.map((n) => (n.readAt ? n : { ...n, readAt: now })),
    }));
    await api.markAllNotificationsRead();
  },

  clearNotifications: () => set({ notifications: [] }),

  refreshSchedules: async () => {
    const { items } = await api.listSchedules();
    set({ schedules: items });
  },

  setMcpHealthList: (servers) => {
    const next: Record<string, McpServerHealthDto> = {};
    for (const h of servers) next[h.serverId] = h;
    set({ mcpHealth: next });
  },

  setMcpServerHealth: (health) =>
    set((s) => ({ mcpHealth: { ...s.mcpHealth, [health.serverId]: health } })),

  refreshMcpHealth: async () => {
    const { servers } = await api.getMcpHealth();
    get().setMcpHealthList(servers);
  },

  discoverAllMcp: async () => {
    const { servers } = await api.discoverAllMcpServers();
    get().setMcpHealthList(servers);
  },

  refreshExternalAgents: async () => {
    const res = await api.getExternalAgents();
    const healthMap: Record<string, ExternalEndpointHealth> = {};
    for (const h of res.health) healthMap[h.endpointId] = h;
    set({ externalAgents: res.agents, externalHealth: healthMap });
  },

  discoverExternalAgents: async (endpointId) => {
    const res = await api.discoverExternalAgents(endpointId);
    const healthMap: Record<string, ExternalEndpointHealth> = {};
    for (const h of res.health) healthMap[h.endpointId] = h;
    set({ externalAgents: res.agents, externalHealth: healthMap });
  },
}));
