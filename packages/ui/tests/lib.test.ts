import { LlmApiProtocolSchema, type RunRecord, type TaskRecord } from "@nango/shared";
import { describe, expect, it } from "vitest";
import { LLM_PROVIDER_PRESETS } from "../src/lib/provider-catalog";
import { formatRoute, parseRoute } from "../src/lib/router";
import {
  canCancelTask,
  canRetryTask,
  formatSpanDuration,
  getTaskSource,
  getTaskTotalTokens,
  isBackgroundTask,
} from "../src/lib/task-meta";

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "tsk_1",
    sessionId: "ses_1",
    parentTaskId: null,
    scheduleId: null,
    agentId: "supervisor",
    executorKind: "builtin",
    title: "Test task",
    goal: "Do work",
    input: null,
    strategy: "react",
    plan: null,
    joinGroupId: null,
    deliveryMode: "notify",
    waitFor: null,
    workingDir: null,
    unattended: false,
    status: "completed",
    outcomeSummary: null,
    error: null,
    createdAt: "2026-12-31T10:00:00.000Z",
    updatedAt: "2026-12-31T10:00:05.000Z",
    completedAt: "2026-12-31T10:00:05.000Z",
    ...overrides,
  };
}

describe("UI router helpers", () => {
  it("parses and formats section/id routes and strips selectedId on fullscreen sections", () => {
    expect(parseRoute("/")).toEqual({ section: "tasks", selectedId: null });
    expect(parseRoute("/unknown/foo")).toEqual({ section: "tasks", selectedId: null });
    expect(parseRoute("/tasks/tsk_123?tab=runs#top")).toEqual({
      section: "tasks",
      selectedId: "tsk_123",
    });
    expect(parseRoute("/agents/my%20agent")).toEqual({
      section: "agents",
      selectedId: "my agent",
    });
    expect(parseRoute("/credentials/cred_1")).toEqual({
      section: "credentials",
      selectedId: null,
    });

    expect(formatRoute("tasks", null)).toBe("/");
    expect(formatRoute("tasks", "tsk_1")).toBe("/tasks/tsk_1");
    expect(formatRoute("settings", "ignored")).toBe("/settings");
  });
});

describe("UI task-meta helpers", () => {
  it("derives task source, background flag, lifecycle controls, duration, and total tokens", () => {
    expect(getTaskSource(makeTask({ scheduleId: "sched_1" }))).toEqual({
      kind: "schedule",
      label: "Schedule",
    });
    expect(getTaskSource(makeTask({ input: { proactiveRuleId: "r1" } }))).toEqual({
      kind: "proactive",
      label: "Proactive",
    });
    expect(getTaskSource(makeTask({ parentTaskId: "tsk_parent" }))).toEqual({
      kind: "subtask",
      label: "Subtask",
    });
    expect(getTaskSource(makeTask())).toEqual({ kind: "chat", label: "Chat" });

    expect(isBackgroundTask(makeTask({ unattended: true }))).toBe(true);
    expect(isBackgroundTask(makeTask({ unattended: false }))).toBe(false);

    expect(canCancelTask("running")).toBe(true);
    expect(canCancelTask("waiting_interaction")).toBe(true);
    expect(canCancelTask("completed")).toBe(false);
    expect(canRetryTask("failed")).toBe(true);
    expect(canRetryTask("cancelled")).toBe(true);
    expect(canRetryTask("running")).toBe(false);

    expect(formatSpanDuration("2026-12-31T10:00:00.000Z", "2026-12-31T10:00:05.000Z")).toBe("5.0s");
    expect(formatSpanDuration("2026-12-31T10:00:00.000Z", null)).toBeNull();

    const runs: RunRecord[] = [
      {
        id: "run_1",
        taskId: "tsk_1",
        executorKind: "builtin",
        agentId: "supervisor",
        attemptNo: 1,
        stepCursor: 1,
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        status: "failed",
        error: "timeout",
        startedAt: "2026-12-31T10:00:00.000Z",
        finishedAt: "2026-12-31T10:00:02.000Z",
      },
      {
        id: "run_2",
        taskId: "tsk_1",
        executorKind: "builtin",
        agentId: "supervisor",
        attemptNo: 2,
        stepCursor: 1,
        usage: { inputTokens: 120, outputTokens: 80, totalTokens: 200 },
        status: "completed",
        error: null,
        startedAt: "2026-12-31T10:00:03.000Z",
        finishedAt: "2026-12-31T10:00:05.000Z",
      },
    ];
    expect(getTaskTotalTokens(runs)).toBe(350);
  });
});

describe("UI LLM provider catalog", () => {
  it("contains unique preset IDs with valid API protocols and HTTP(S) base URLs", () => {
    const ids = new Set<string>();
    for (const preset of LLM_PROVIDER_PRESETS) {
      expect(ids.has(preset.id), `duplicate preset id: ${preset.id}`).toBe(false);
      ids.add(preset.id);
      expect(LlmApiProtocolSchema.safeParse(preset.apiProtocol).success).toBe(true);
      if (preset.defaultBaseUrl) {
        expect(() => new URL(preset.defaultBaseUrl)).not.toThrow();
      }
    }
    expect(ids.size).toBeGreaterThanOrEqual(8);
  });
});
