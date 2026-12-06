import { describe, it, expect } from "vitest";
import {
  VIEW_SUGGESTIONS,
  buildViewSuggestionsConfig,
} from "@/lib/copilot/view-suggestions";
import type { WorkspaceView } from "@/lib/copilot/shared-state-schema";

const EXPECTED_VIEWS: readonly WorkspaceView[] = [
  "agent",
  "skills",
  "kb",
  "schedules",
  "datasource",
  "ssh-server",
  "mcp",
  "verification",
  "evaluation",
  "web-auto",
  "trace",
];

describe("view-suggestions", () => {
  it("defines exactly 2 concise English starter suggestions for all 10 editors and trace", () => {
    for (const view of EXPECTED_VIEWS) {
      const items = VIEW_SUGGESTIONS[view];
      expect(items, `missing suggestions for view "${view}"`).toBeDefined();
      expect(items).toHaveLength(2);
      for (const item of items!) {
        expect(item.title.length).toBeGreaterThan(0);
        expect(item.title.length).toBeLessThanOrEqual(32);
        expect(item.message.length).toBeGreaterThan(0);
        expect(item.title).toMatch(/^[\x20-\x7E]+$/);
        expect(item.message).toMatch(/^[\x20-\x7E]+$/);
      }
    }
  });

  it("returns static before-first-message config scoped to agentId when a matching detail page is open", () => {
    const traceConfig = buildViewSuggestionsConfig({
      activeView: "trace",
      activeResourceId: "trace-1",
      activeEditorResourceType: "trace",
      hasResourceData: true,
      isSharedStateEnabled: true,
      agentId: "agent-1",
    });

    expect(traceConfig).toEqual({
      available: "before-first-message",
      consumerAgentId: "agent-1",
      suggestions: VIEW_SUGGESTIONS.trace,
    });

    // `schedules` view maps to singular `schedule` editor resourceType.
    const scheduleConfig = buildViewSuggestionsConfig({
      activeView: "schedules",
      activeResourceId: "sched-1",
      activeEditorResourceType: "schedule",
      hasResourceData: true,
      isSharedStateEnabled: true,
      agentId: "agent-1",
    });

    expect(scheduleConfig).toEqual({
      available: "before-first-message",
      consumerAgentId: "agent-1",
      suggestions: VIEW_SUGGESTIONS.schedules,
    });
  });

  it("returns null on index/list routes or during cross-view unmount races", () => {
    // Switching from /agent/<id> to /skills before the old editor unmounts:
    // activeResourceId is null and activeEditor is still "agent".
    expect(
      buildViewSuggestionsConfig({
        activeView: "skills",
        activeResourceId: null,
        activeEditorResourceType: "agent",
        hasResourceData: true,
        isSharedStateEnabled: true,
        agentId: "agent-1",
      }),
    ).toBeNull();

    // Navigating between detail pages before the old editor unmounts:
    // activeView is "skills" while activeEditor is still "agent".
    expect(
      buildViewSuggestionsConfig({
        activeView: "skills",
        activeResourceId: "skill-1",
        activeEditorResourceType: "agent",
        hasResourceData: true,
        isSharedStateEnabled: true,
        agentId: "agent-1",
      }),
    ).toBeNull();
  });

  it("returns null when shared state is disabled, no resource is open, or view is unsupported", () => {
    expect(
      buildViewSuggestionsConfig({
        activeView: "agent",
        activeResourceId: "agent-id",
        activeEditorResourceType: "agent",
        hasResourceData: true,
        isSharedStateEnabled: false,
        agentId: "agent-1",
      }),
    ).toBeNull();

    expect(
      buildViewSuggestionsConfig({
        activeView: "agent",
        activeResourceId: "agent-id",
        activeEditorResourceType: "agent",
        hasResourceData: false,
        isSharedStateEnabled: true,
        agentId: "agent-1",
      }),
    ).toBeNull();

    expect(
      buildViewSuggestionsConfig({
        activeView: "dashboard",
        activeResourceId: "dash-1",
        activeEditorResourceType: "dashboard",
        hasResourceData: true,
        isSharedStateEnabled: true,
        agentId: "agent-1",
      }),
    ).toBeNull();

    expect(
      buildViewSuggestionsConfig({
        activeView: "agent",
        activeResourceId: "agent-id",
        activeEditorResourceType: "agent",
        hasResourceData: true,
        isSharedStateEnabled: true,
        agentId: "",
      }),
    ).toBeNull();
  });
});
