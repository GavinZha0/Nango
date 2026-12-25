import { create } from "zustand";
import { api, type McpServerHealthDto, type TaskBoardItem, type WorkspaceDto } from "../lib/api";
import { formatRoute, parseRoute, pushRoute } from "../lib/router";

export type NavSection =
  | "tasks"
  | "agents"
  | "teams"
  | "skills"
  | "mcp"
  | "credentials"
  | "settings";

interface WorkbenchState {
  activeSection: NavSection;
  selectedId: string | null;
  leftOpen: boolean;
  rightOpen: boolean;
  theme: "dark" | "light";
  workspace: WorkspaceDto | null;
  board: TaskBoardItem[];
  mcpHealth: Record<string, McpServerHealthDto>;

  setSection: (section: NavSection) => void;
  selectItem: (id: string | null) => void;
  navigate: (path: string) => { path: string; section: NavSection; selectedId: string | null };
  syncFromLocation: () => void;
  toggleLeft: () => void;
  toggleRight: () => void;
  toggleTheme: () => void;
  refreshWorkspace: () => Promise<void>;
  refreshBoard: () => Promise<void>;
  setMcpHealthList: (servers: McpServerHealthDto[]) => void;
  setMcpServerHealth: (health: McpServerHealthDto) => void;
  refreshMcpHealth: () => Promise<void>;
  discoverAllMcp: () => Promise<void>;
}

const initialRoute =
  typeof window !== "undefined"
    ? parseRoute(window.location.pathname)
    : { section: "tasks" as NavSection, selectedId: null };

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  activeSection: initialRoute.section,
  selectedId: initialRoute.selectedId,
  leftOpen: true,
  rightOpen: true,
  theme: "dark",
  workspace: null,
  board: [],
  mcpHealth: {},

  setSection: (section) => {
    const prev = get();
    const same = prev.activeSection === section;
    const nextSelected = same ? prev.selectedId : null;
    set({
      activeSection: section,
      leftOpen: same ? !prev.leftOpen : true,
      selectedId: nextSelected,
    });
    if (!same) {
      pushRoute(formatRoute(section, nextSelected));
    }
  },

  selectItem: (id) => {
    set({ selectedId: id });
    pushRoute(formatRoute(get().activeSection, id));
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
}));
