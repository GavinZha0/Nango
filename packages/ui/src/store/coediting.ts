// Shared State Editor Registration Stack & client_tool dispatch (zero CopilotKit).
// SECURITY: Sensitive fields are redacted before leaving the browser as workspaceContext.
import type { WorkspaceContext } from "@nango/shared";
import { create } from "zustand";
import { useWorkbenchStore } from "./workbench";

export type EditableResourceType = "agent" | "skill" | "mcp" | "kb";

export interface EditorRegistration {
  instanceId: string;
  resourceType: EditableResourceType;
  resourceId: string;
  isReadOnly?: boolean;
  applyDraft: (draft: Record<string, unknown>) => string[];
  discardDraft: () => void;
}

const SENSITIVE_KEYS = /apiKey|password|secret|token|privateKey/i;

export function sanitizeDraft(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    out[k] = SENSITIVE_KEYS.test(k) ? "[REDACTED]" : v;
  }
  return out;
}

interface CoeditingState {
  editors: EditorRegistration[];
  activeEditor: EditorRegistration | null;
  workspaceContext: WorkspaceContext | null;

  registerEditor: (editor: EditorRegistration) => void;
  unregisterEditor: (instanceId: string) => void;
  setWorkspaceContext: (ctx: WorkspaceContext | null) => void;
  handleClientTool: (name: string, args: unknown) => Promise<unknown>;
}

export const useCoeditingStore = create<CoeditingState>((set, get) => ({
  editors: [],
  activeEditor: null,
  workspaceContext: null,

  registerEditor: (editor) =>
    set((s) => {
      const next = [...s.editors.filter((e) => e.instanceId !== editor.instanceId), editor];
      return { editors: next, activeEditor: editor };
    }),

  unregisterEditor: (instanceId) =>
    set((s) => {
      const next = s.editors.filter((e) => e.instanceId !== instanceId);
      return {
        editors: next,
        activeEditor: next.length > 0 ? next[next.length - 1]! : null,
        ...(next.length === 0 ? { workspaceContext: null } : {}),
      };
    }),

  setWorkspaceContext: (workspaceContext) => set({ workspaceContext }),

  handleClientTool: async (name, args) => {
    const a = (args ?? {}) as Record<string, unknown>;

    if (name === "navigate_to") {
      const target = typeof a.path === "string" ? a.path.trim() : "";
      if (!target) throw new Error("path is required");
      return useWorkbenchStore.getState().navigate(target);
    }

    const active = get().activeEditor;
    if (!active) {
      throw new Error("No active editor is open on the left panel");
    }
    if (a.resourceType && a.resourceType !== active.resourceType) {
      throw new Error(`Active editor is '${active.resourceType}', not '${String(a.resourceType)}'`);
    }
    if (active.isReadOnly) {
      throw new Error("Active editor is read-only");
    }

    if (name === "propose_page_edit") {
      const draft = a.draftData;
      if (!draft || typeof draft !== "object") {
        throw new Error("draftData must be an object");
      }
      const appliedFields = active.applyDraft(draft as Record<string, unknown>);
      return { appliedFields, highlightSave: appliedFields.length > 0 };
    }

    if (name === "discard_page_edit") {
      active.discardDraft();
      return { discarded: true };
    }

    throw new Error(`Unknown client tool: ${name}`);
  },
}));
