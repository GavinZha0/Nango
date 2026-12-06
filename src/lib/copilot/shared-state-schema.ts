/**
 * Nango Shared State Schema
 * Defines the structure for workspace page context shared between the React
 * frontend (via CopilotKit `useAgentContext`) and the agent runtime.
 */

/** Canonical AG-UI context entry description used by `useAgentContext` and
 *  server-side `extractRunInputFromBody`. */
export const WORKSPACE_PAGE_CONTEXT_DESCRIPTION =
  "Active Nango workspace page context (read-only)";

export type WorkspaceView =
  | "dashboard" | "artifact" | "schedules" | "notifications"
  | "agent" | "mcp" | "skills" | "kb" | "datasource" | "ssh-server"
  | "verification" | "evaluation" | "outcomes" | "profile"
  | "user" | "credential" | "config" | "trace"
  | "none" | "web-auto";

export interface NangoSharedState {
  /**
   * Context Injection (Frontend -> Agent)
   * The frontend updates this when the user navigates across panels.
   * Gives the Agent ambient awareness of what the user is currently looking at.
   */
  context: {
    activeUrl: string;
    activeView: WorkspaceView;
    activeResourceId: string | null;
    activeResourceData?: Record<string, unknown> | null;
  };
}

export const defaultSharedState: NangoSharedState = {
  context: {
    activeUrl: "/",
    activeView: "none",
    activeResourceId: null,
    activeResourceData: null,
  },
};
