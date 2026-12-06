import { describe, expect, it } from "vitest";
import {
  countPendingApprovals,
  extractToolArgumentPreview,
  formatGroupToolNames,
  isToolCallFailed,
  matchesPendingApproval,
  summarizeToolCallGroup,
  type GroupToolCallEntry,
} from "@/lib/copilot/tool-call-group";

function makeCall(
  id: string,
  name: string,
  args: Record<string, unknown> | string = {},
  toolMessage?: { content?: string; error?: string },
): GroupToolCallEntry {
  return {
    toolCall: {
      id,
      function: {
        name,
        arguments: typeof args === "string" ? args : JSON.stringify(args),
      },
    },
    toolMessage,
  };
}

describe("matchesPendingApproval", () => {
  it("matches strictly by toolCallId and never falls back to toolName when toolCallId is set", () => {
    const historical = makeCall("tc-old", "run_ssh_command", { cmd: "ls" }, { content: '{"ok":true}' });
    const current = makeCall("tc-new", "run_ssh_command", { cmd: "rm -rf /tmp/x" });
    const approval = {
      toolCallId: "tc-new",
      toolName: "run_ssh_command",
      args: { cmd: "rm -rf /tmp/x" },
    };

    expect(matchesPendingApproval(historical, approval)).toBe(false);
    expect(matchesPendingApproval(current, approval)).toBe(true);
  });

  it("falls back to toolName + args only when toolCallId is absent and call is in-flight", () => {
    const completed = makeCall("tc-1", "write_file", { path: "a.txt" }, { content: '{"ok":true}' });
    const inFlightSameArgs = makeCall("tc-2", "write_file", { path: "a.txt" });
    const inFlightOtherArgs = makeCall("tc-3", "write_file", { path: "b.txt" });
    const approval = { toolName: "write_file", args: { path: "a.txt" } };

    expect(matchesPendingApproval(completed, approval)).toBe(false);
    expect(matchesPendingApproval(inFlightSameArgs, approval)).toBe(true);
    expect(matchesPendingApproval(inFlightOtherArgs, approval)).toBe(false);
  });
});

describe("isToolCallFailed", () => {
  it("detects protocol errors and Nango structured failure envelopes", () => {
    expect(isToolCallFailed(makeCall("1", "t", {}, { error: "Transport failed" }))).toBe(true);
    expect(
      isToolCallFailed(makeCall("2", "t", {}, { content: JSON.stringify({ isError: true, message: "boom" }) })),
    ).toBe(true);
    expect(
      isToolCallFailed(makeCall("3", "t", {}, { content: JSON.stringify({ ok: false, error: "denied" }) })),
    ).toBe(true);
    expect(
      isToolCallFailed(makeCall("4", "t", {}, { content: JSON.stringify({ exitCode: 1, stderr: "Traceback" }) })),
    ).toBe(true);
  });

  it("does not flag successes, warnings, or in-flight calls as failed", () => {
    expect(isToolCallFailed(makeCall("1", "t"))).toBe(false);
    expect(
      isToolCallFailed(makeCall("2", "t", {}, { content: JSON.stringify({ ok: true }) })),
    ).toBe(false);
    expect(
      isToolCallFailed(makeCall("3", "t", {}, { content: JSON.stringify({ exitCode: 0, stdout: "ok" }) })),
    ).toBe(false);
    expect(
      isToolCallFailed(
        makeCall(
          "4",
          "t",
          {},
          { content: JSON.stringify({ isError: true, severity: "warning", message: "replay" }) },
        ),
      ),
    ).toBe(false);
  });
});

describe("formatGroupToolNames and extractToolArgumentPreview", () => {
  it("deduplicates names in first-seen order with multipliers", () => {
    const calls = [
      makeCall("1", "read_file"),
      makeCall("2", "grep_files"),
      makeCall("3", "read_file"),
    ];
    expect(formatGroupToolNames(calls)).toBe("read_file ×2, grep_files");
  });

  it("extracts the first non-empty string argument and tolerates invalid JSON", () => {
    expect(extractToolArgumentPreview(JSON.stringify({ limit: 10, path: "  src/\napp.ts  " }))).toBe(
      "src/ app.ts",
    );
    expect(extractToolArgumentPreview('{"path": "partial')).toBeUndefined();
    expect(extractToolArgumentPreview(JSON.stringify({ count: 5 }))).toBeUndefined();
  });
});

describe("summarizeToolCallGroup", () => {
  it("surfaces approval status regardless of which call in the group is awaiting approval", () => {
    const calls = [
      makeCall("tc-1", "read_file", { path: "a.ts" }, { content: '{"ok":true}' }),
      makeCall("tc-2", "write_file", { path: "a.ts" }),
    ];
    const summary = summarizeToolCallGroup(calls, true, [
      { toolCallId: "tc-2", toolName: "write_file" },
    ]);

    expect(summary.status).toBe("approval");
    expect(summary.pendingApprovalCount).toBe(1);
    expect(countPendingApprovals(calls, [{ toolCallId: "tc-2", toolName: "write_file" }])).toBe(1);
  });

  it("counts Nango failures and does not report running once all calls have results", () => {
    const calls = [
      makeCall("tc-1", "read_file", { path: "a.ts" }, { content: JSON.stringify({ ok: true }) }),
      makeCall(
        "tc-2",
        "run_ssh_command",
        { cmd: "fail" },
        { content: JSON.stringify({ isError: true, message: "command blocked" }) },
      ),
    ];

    // Even while the turn is still active (e.g. LLM writing final reply),
    // completed calls should not appear as "running".
    const summary = summarizeToolCallGroup(calls, true, []);
    expect(summary.current).toBeUndefined();
    expect(summary.failedCount).toBe(1);
    expect(summary.status).toBe("failed");
    expect(summary.namesLabel).toBe("read_file, run_ssh_command");
  });

  it("tracks the in-flight call while active and clears running state when inactive", () => {
    const calls = [
      makeCall("tc-1", "read_file", { path: "a.ts" }, { content: '{"ok":true}' }),
      makeCall("tc-2", "grep_files", { query: "useToolApproval" }),
    ];

    const active = summarizeToolCallGroup(calls, true, []);
    expect(active.status).toBe("running");
    expect(active.current?.toolCall.id).toBe("tc-2");
    expect(active.currentPreview).toBe("useToolApproval");

    const stopped = summarizeToolCallGroup(calls, false, []);
    expect(stopped.status).toBe("done");
    expect(stopped.current).toBeUndefined();
  });
});
