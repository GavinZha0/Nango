"use client";

import { useEffect, useMemo } from "react";
import { usePathname } from "next/navigation";
import {
  useAgentContext,
  useConfigureSuggestions,
  useCopilotKit,
} from "@/lib/copilot/client";
import { resolveActivePanel } from "@/components/layout/sidebar-panel-registry";
import {
  WORKSPACE_PAGE_CONTEXT_DESCRIPTION,
  type WorkspaceView,
} from "@/lib/copilot/shared-state-schema";
import { buildViewSuggestionsConfig } from "@/lib/copilot/view-suggestions";
import { useWorkspaceStore } from "@/store/workspace";
import { useCopilotStateStore } from "@/store/copilot";
import { useValidatedFrontendTool } from "@/lib/copilot/frontend-tool-helpers";
import { RESOURCE_TYPES } from "@/lib/copilot/resource-registry";
import { executeProposePageEdit, executeDiscardPageEdit } from "@/lib/copilot/tool-handlers";
import { resolveSharedStateEnabled } from "@/lib/types/builtin-agent";
import { z } from "zod";

/**
 * Hook to be used ONLY inside CopilotKitProvider (e.g., RightPanel).
 * Publishes read-only workspace URL/editor context via CopilotKit's
 * `useAgentContext` (leaving `agent.state` clean), mirrors it into Zustand,
 * and registers view-scoped static starter suggestions.
 */
export function useCopilotSharedStateSync(activeAgentId: string) {
  const builtinAgents = useWorkspaceStore((s) => s.builtinAgents);
  const activeAgent = builtinAgents.find((a) => a.id === activeAgentId);
  const pathname = usePathname();

  const isSharedStateEnabled = resolveSharedStateEnabled(activeAgent);

  const setGlobalState = useCopilotStateStore((s) => s.setState);
  const activeResourceData = useCopilotStateStore((s) => s.activeResourceData);
  const activeEditor = useCopilotStateStore((s) => s.activeEditor);
  const { copilotkit } = useCopilotKit();

  // Infer context from URL
  const { activeUrl, activeView, activeResourceId } = useMemo(() => {
    if (!pathname) {
      return { activeUrl: "/", activeView: "none" as const, activeResourceId: null };
    }

    let panelId: WorkspaceView = resolveActivePanel(pathname) ?? "none";

    // For toolbar items that are not in the panel registry (notifications, admin routes)
    if (panelId === "none") {
      if (pathname.startsWith("/notifications")) panelId = "notifications";
      else if (pathname.startsWith("/outcomes")) panelId = "outcomes";
      else if (pathname.startsWith("/profile")) panelId = "profile";
      else if (pathname.startsWith("/admin/user")) panelId = "user";
      else if (pathname.startsWith("/admin/credential")) panelId = "credential";
      else if (pathname.startsWith("/admin/config")) panelId = "config";
      else if (pathname.startsWith("/trace")) panelId = "trace";
    }

    // Extract the resource ID (ignoring reserved creation segments)
    let resourceId: string | null = null;
    const parts = pathname.split("/").filter(Boolean);
    if (parts.length > 1 && panelId !== "none") {
      const uuidSegment = parts.find((p) =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p),
      );
      const candidate = uuidSegment || parts[parts.length - 1] || null;
      if (candidate && candidate !== "new" && candidate !== "create") {
        resourceId = candidate;
      }
    }

    return { activeUrl: pathname, activeView: panelId, activeResourceId: resourceId };
  }, [pathname]);

  const contextPayload = useMemo(
    () => ({
      activeUrl,
      activeView,
      activeResourceId,
      activeResourceData: isSharedStateEnabled ? activeResourceData : null,
    }),
    [activeUrl, activeView, activeResourceId, activeResourceData, isSharedStateEnabled],
  );

  // Publish read-only workspace context through AG-UI `input.context` instead of
  // `agent.state`, so BuiltInAgent renders it under `## Context from the application`
  // without advertising state-mutation tools and external agents keep their own state.
  const serializedContext = useMemo(
    () => JSON.stringify(contextPayload),
    [contextPayload],
  );
  useAgentContext({
    description: WORKSPACE_PAGE_CONTEXT_DESCRIPTION,
    value: serializedContext,
  });

  // Mirror current context into the global Zustand store for UI consumers.
  useEffect(() => {
    setGlobalState({ context: contextPayload });
  }, [contextPayload, setGlobalState]);

  // Register view-scoped static starter suggestions (zero LLM cost).
  const activeEditorResourceType = activeEditor?.resourceType ?? null;
  const suggestionsConfig = useMemo(
    () =>
      buildViewSuggestionsConfig({
        activeView,
        activeResourceId,
        activeEditorResourceType,
        hasResourceData: activeResourceData !== null,
        isSharedStateEnabled,
        agentId: activeAgentId,
      }),
    [
      activeView,
      activeResourceId,
      activeEditorResourceType,
      activeResourceData,
      isSharedStateEnabled,
      activeAgentId,
    ],
  );
  useConfigureSuggestions(suggestionsConfig, [suggestionsConfig]);

  // QUIRK: CopilotKit's `useConfigureSuggestions` calls `removeSuggestionsConfig`
  // when config flips to null, but `SuggestionEngine.removeSuggestionsConfig`
  // does not clear cached `_suggestions[agentId]`. Clear explicitly on transition
  // to null so stale detail suggestions disappear when leaving a detail page.
  useEffect(() => {
    if (!suggestionsConfig && activeAgentId) {
      copilotkit.clearSuggestions(activeAgentId);
    }
  }, [copilotkit, suggestionsConfig, activeAgentId]);

  // Tool: propose_page_edit
  useValidatedFrontendTool({
    name: "propose_page_edit",
    available: isSharedStateEnabled,
    description: [
      "Propose changes to the resource currently open in the editor.",
      "The frontend will show a preview; the user decides whether to save.",
      "Send ONLY editable fields you want to change.",
      "Format: dates as ISO 8601 (e.g. 2025-06-15T00:00:00.000Z), cron as standard 5-field.",
      "Only works when the user is viewing an editable page with existing data.",
    ].join(" "),
    parameters: z.object({
      resourceType: z.enum(RESOURCE_TYPES).describe("The exact type of resource being modified matching current URL view."),
      draftData: z.record(z.string(), z.unknown()).describe("The fields and values to modify conforming strictly to the Resource Draft Contracts in system prompt. Unknown fields are rejected."),
    }),
    handler: async ({ resourceType, draftData }) => {
      return executeProposePageEdit({ resourceType, draftData });
    },
  });

  // Tool: discard_page_edit
  useValidatedFrontendTool({
    name: "discard_page_edit",
    available: isSharedStateEnabled,
    description: "Discard previously proposed draft changes and restore original values in the editor.",
    parameters: z.object({
      resourceType: z.enum(RESOURCE_TYPES).describe("The exact type of resource whose draft should be discarded."),
    }),
    handler: async ({ resourceType }) => {
      return executeDiscardPageEdit({ resourceType });
    },
  });

  return null;
}

/**
 * A custom hook to access shared context data.
 */
export function useCopilotSharedState() {
  const state = useCopilotStateStore((s) => s.state);
  const setActiveResourceData = useCopilotStateStore((s) => s.setActiveResourceData);

  return {
    state,
    setActiveResourceData,
  };
}
