import type { WorkspaceView } from "@/lib/copilot/shared-state-schema";

export interface ViewStarterSuggestion {
  readonly title: string;
  readonly message: string;
}

export interface StaticViewSuggestionsConfig {
  readonly available: "before-first-message";
  readonly consumerAgentId: string;
  readonly suggestions: Array<{ title: string; message: string }>;
}

/**
 * Static zero-LLM-cost starter suggestions per workspace view (2 per view).
 * Shown only before the first message when an agent with Shared State enabled
 * has an active resource or trace open.
 */
export const VIEW_SUGGESTIONS: Partial<
  Record<WorkspaceView, readonly [ViewStarterSuggestion, ViewStarterSuggestion]>
> = {
  agent: [
    {
      title: "Optimize prompt",
      message: "Review and improve this agent's system prompt, then propose a draft.",
    },
    {
      title: "Audit tools & approval",
      message: "Review this agent's bound tools and approval mode for risks or gaps.",
    },
  ],
  skills: [
    {
      title: "Refine SKILL.md",
      message: "Review the open SKILL.md for clarity and triggers, then propose a draft.",
    },
    {
      title: "Review scripts",
      message: "Audit this skill's helper files and scripts for safety and edge cases.",
    },
  ],
  kb: [
    {
      title: "Polish this page",
      message: "Improve the clarity and structure of this knowledge page and propose a draft.",
    },
    {
      title: "Summarize page",
      message: "Draft a concise description summarizing this knowledge page.",
    },
  ],
  schedules: [
    {
      title: "Validate schedule",
      message: "Verify this schedule's trigger expression and timezone.",
    },
    {
      title: "Improve task prompt",
      message: "Refine this schedule's task instructions and propose a draft.",
    },
  ],
  datasource: [
    {
      title: "Audit access policy",
      message: "Review this data source's read-only and table allow/deny rules.",
    },
    {
      title: "Improve description",
      message: "Draft a clearer description for this data source so agents query it accurately.",
    },
  ],
  "ssh-server": [
    {
      title: "Audit command policy",
      message: "Review this SSH host's command allow/deny rules for security gaps.",
    },
    {
      title: "Tighten permissions",
      message: "Suggest stricter command rules for this SSH host and propose a draft.",
    },
  ],
  mcp: [
    {
      title: "Fill valid args",
      message: "Generate valid test arguments for the selected MCP tool.",
    },
    {
      title: "Test edge cases",
      message: "Propose boundary or edge-case arguments for the selected MCP tool.",
    },
  ],
  verification: [
    {
      title: "Add assertions",
      message: "Propose stronger JSONPath or schema assertions for the selected test case.",
    },
    {
      title: "Generate edge cases",
      message: "Suggest missing boundary or error test cases for this verification suite.",
    },
  ],
  evaluation: [
    {
      title: "Improve eval turns",
      message: "Refine the selected evaluation case's prompts and expected outputs.",
    },
    {
      title: "Tune assertions",
      message: "Review and improve the assertions for the selected evaluation case.",
    },
  ],
  "web-auto": [
    {
      title: "Harden script",
      message: "Review the selected web-auto script for fragile selectors or timing issues.",
    },
    {
      title: "Add assertions",
      message: "Propose better page assertions for the selected web-auto test case.",
    },
  ],
  trace: [
    {
      title: "Diagnose failure",
      message: "Analyze this trace, identify errors or root causes, and summarize findings.",
    },
    {
      title: "Find bottlenecks",
      message: "Inspect this trace and report the slowest runs and tool calls.",
    },
  ],
};

const VIEW_TO_EDITOR_RESOURCE_TYPE: Partial<Record<WorkspaceView, string>> = {
  agent: "agent",
  skills: "skills",
  kb: "kb",
  schedules: "schedule",
  datasource: "datasource",
  "ssh-server": "ssh-server",
  mcp: "mcp",
  verification: "verification",
  evaluation: "evaluation",
  "web-auto": "web-auto",
  trace: "trace",
};

export function buildViewSuggestionsConfig(params: {
  activeView: WorkspaceView;
  activeResourceId: string | null;
  activeEditorResourceType: string | null;
  hasResourceData: boolean;
  isSharedStateEnabled: boolean;
  agentId: string;
}): StaticViewSuggestionsConfig | null {
  if (
    !params.isSharedStateEnabled
    || !params.hasResourceData
    || !params.activeResourceId
    || !params.agentId
  ) {
    return null;
  }
  const expectedResourceType = VIEW_TO_EDITOR_RESOURCE_TYPE[params.activeView];
  if (!expectedResourceType || params.activeEditorResourceType !== expectedResourceType) {
    return null;
  }
  const items = VIEW_SUGGESTIONS[params.activeView];
  if (!items) return null;
  return {
    available: "before-first-message",
    consumerAgentId: params.agentId,
    suggestions: items.map((item) => ({ title: item.title, message: item.message })),
  };
}
