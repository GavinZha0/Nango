import { describe, it, expect, vi, beforeEach } from "vitest";

import { runToolApprovalGate } from "@/lib/runner/tool-approval";

// Mock the dependencies
const mockReadEvents = vi.fn().mockResolvedValue([]);
const mockRecordEvent = vi.fn().mockResolvedValue(undefined);

vi.mock("@/lib/runner/event-store", () => ({
  readEvents: (...args: unknown[]) => mockReadEvents(...args),
  recordEvent: (...args: unknown[]) => mockRecordEvent(...args),
}));

let subscribers: ((event: unknown) => void)[] = [];
const mockSubscribe = vi.fn().mockImplementation((_userId: string, fn: (event: unknown) => void) => {
  subscribers.push(fn);
  return () => {
    subscribers = subscribers.filter((s) => s !== fn);
  };
});
const mockPublish = vi.fn().mockImplementation((_userId: string, event: unknown) => {
  for (const sub of subscribers) {
    sub(event);
  }
});

vi.mock("@/lib/runner/event-bus", () => ({
  subscribe: (...args: unknown[]) => mockSubscribe(...args),
  publish: (...args: unknown[]) => mockPublish(...args),
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([
            {
              commandApprove: ["^dangerous-cmd.*"],
            },
          ]),
        }),
      }),
    }),
  },
}));

describe("runToolApprovalGate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    subscribers = [];
  });

  it("proceeds without approval if approvalMode is 'never' for non-critical tools", async () => {
    const res = await runToolApprovalGate({
      toolName: "some_tool",
      args: {},
      approvalMode: "never",
      runId: "run123",
      userId: "user123",
    });

    expect(res).toEqual({ proceed: true });
    expect(mockRecordEvent).not.toHaveBeenCalled();
  });

  it("gates execution in 'always' mode and proceeds if user approves", async () => {
    const gatePromise = runToolApprovalGate({
      toolName: "delete_user",
      args: { id: "user_555" },
      approvalMode: "always",
      runId: "run123",
      userId: "user123",
    });

    await new Promise((r) => setTimeout(r, 10));

    expect(mockRecordEvent).toHaveBeenCalled();
    const eventPayload = mockRecordEvent.mock.calls[0][3] as Record<string, unknown>;
    expect(eventPayload.toolName).toBe("delete_user");

    const approvalId = eventPayload.approvalId as string;
    expect(approvalId).toBeDefined();

    mockPublish("user123", {
      kind: "tool_approval_resolved",
      runId: "run123",
      approvalId,
      approved: true,
    });

    const res = await gatePromise;
    expect(res).toEqual({ proceed: true });
  });

  it("intercepts in 'auto' mode if destructive command is detected", async () => {
    const gatePromise = runToolApprovalGate({
      toolName: "run_ssh_command",
      args: { serverName: "prod", command: "rm -rf /tmp/data" },
      approvalMode: "auto",
      runId: "run123",
      userId: "user123",
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(mockRecordEvent).toHaveBeenCalled();

    const eventPayload = mockRecordEvent.mock.calls[0][3] as Record<string, unknown>;
    const approvalId = eventPayload.approvalId as string;

    mockPublish("user123", {
      kind: "tool_approval_resolved",
      runId: "run123",
      approvalId,
      approved: false,
    });

    const res = await gatePromise;
    expect(res).toEqual({
      proceed: false,
      result: {
        isError: true,
        message: "Tool execution was rejected or timed out by the user.",
      },
    });
  });

  // BUG-9 regression: write-SQL detection must read the real tool param
  // `sql_text`. A previous version read `sql`, so this check never fired.
  it("intercepts a write SQL in 'auto' mode via the sql_text param", async () => {
    const gatePromise = runToolApprovalGate({
      toolName: "extract_dataset_by_sql",
      args: { sql_text: "DELETE FROM users WHERE id = 1" },
      approvalMode: "auto",
      runId: "run123",
      userId: "user123",
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(mockRecordEvent).toHaveBeenCalled();
    const approvalId = (mockRecordEvent.mock.calls[0][3] as Record<string, unknown>).approvalId as string;

    mockPublish("user123", { kind: "tool_approval_resolved", runId: "run123", approvalId, approved: false });

    const res = await gatePromise;
    expect(res).toEqual({
      proceed: false,
      result: {
        isError: true,
        message: "Tool execution was rejected or timed out by the user.",
      },
    });
  });

  it("proceeds for a read-only SELECT in 'auto' mode without approval", async () => {
    const res = await runToolApprovalGate({
      toolName: "extract_dataset_by_sql",
      args: { sql_text: "SELECT id, name FROM users" },
      approvalMode: "auto",
      runId: "run123",
      userId: "user123",
    });

    expect(res).toEqual({ proceed: true });
    expect(mockRecordEvent).not.toHaveBeenCalled();
  });

  it("fails closed (requires approval) when commandApprove contains an invalid regex", async () => {
    const { db } = await import("@/lib/db");
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([
            {
              commandApprove: ["[unclosed-regex"],
            },
          ]),
        }),
      }),
    } as never);

    const gatePromise = runToolApprovalGate({
      toolName: "run_ssh_command",
      args: { serverName: "prod", command: "uptime" },
      sshPolicy: { hasAllowlist: true, commandApprove: ["[unclosed-regex"] },
      approvalMode: "auto",
      runId: "run123",
      userId: "user123",
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(mockRecordEvent).toHaveBeenCalled();
    const approvalId = (mockRecordEvent.mock.calls[0][3] as Record<string, unknown>).approvalId as string;

    mockPublish("user123", { kind: "tool_approval_resolved", runId: "run123", approvalId, approved: false });

    const res = await gatePromise;
    expect(res).toEqual({
      proceed: false,
      result: {
        isError: true,
        message: "Tool execution was rejected or timed out by the user.",
      },
    });
  });
});
