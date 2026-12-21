import { create } from "zustand";
import { api, type TaskBoardItem, type WorkspaceDto } from "../lib/api";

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

  setSection: (section: NavSection) => void;
  selectItem: (id: string | null) => void;
  toggleLeft: () => void;
  toggleRight: () => void;
  toggleTheme: () => void;
  refreshWorkspace: () => Promise<void>;
  refreshBoard: () => Promise<void>;
}

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  activeSection: "tasks",
  selectedId: null,
  leftOpen: true,
  rightOpen: true,
  theme: "dark",
  workspace: null,
  board: [],

  setSection: (section) =>
    set((s) => ({
      activeSection: section,
      leftOpen: s.activeSection === section ? !s.leftOpen : true,
      selectedId: s.activeSection === section ? s.selectedId : null,
    })),

  selectItem: (id) => set({ selectedId: id }),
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
}));
