import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockRunToolApprovalGate,
  mockRecordInterceptionLog,
  mockDbRows,
  mockLocalShellEnabled,
} = vi.hoisted(() => ({
  mockRunToolApprovalGate: vi.fn(async () => ({ proceed: true as const })),
  mockRecordInterceptionLog: vi.fn(async () => {}),
  mockDbRows: { current: [] as unknown[] },
  mockLocalShellEnabled: { current: true },
}));

vi.mock("@/lib/runner/tool-approval", () => ({
  runToolApprovalGate: mockRunToolApprovalGate,
}));

vi.mock("@/lib/agent-pipeline/guardrail-service", () => ({
  recordInterceptionLog: mockRecordInterceptionLog,
  getGuardrailConfigCache: () => ({ safetyPolicies: [] }),
}));

vi.mock("@/lib/local-shell/executor.server", () => ({
  isLocalShellEnabled: () => mockLocalShellEnabled.current,
}));

vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => mockDbRows.current,
        }),
      }),
    }),
  },
}));

import { toolApprovalMiddleware } from "@/lib/agent-pipeline/middlewares";
import type { MiddlewareContext } from "@/lib/agent-pipeline/types";

describe("Risk Guard — Layer 1 Pre-Check before HITL Approval", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDbRows.current = [];
    mockLocalShellEnabled.current = true;
  });

  it("blocks SSH commandDeny BEFORE triggering HITL approval", async () => {
    mockDbRows.current = [
      {
        id: "ssh-1",
        commandAllow: ["^uptime$", "^rm "],
        commandDeny: ["^rm\\s+-rf"],
        commandApprove: null,
      },
    ];

    const mw = toolApprovalMiddleware({ approvalMode: "always", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      runId: "run-1",
      userId: "user-1",
      isHeadless: false,
      metadata: { agentSshServerIds: ["ssh-1"] },
    };

    const next = vi.fn(async () => "should-not-run");
    const res = await mw.wrapToolCall(
      ctx,
      { toolName: "run_ssh_command", args: { serverName: "prod", command: "rm -rf /tmp" } },
      next,
    );

    expect(res).toMatchObject({ ok: false, error: "POLICY_DENIED" });
    expect(mockRunToolApprovalGate).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expect(mockRecordInterceptionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "tool_call",
        category: "tool_risk",
        action: "block",
        toolName: "run_ssh_command",
      }),
    );
  });

  it("forwards resolved sshPolicy (hasAllowlist + commandApprove) to HITL gate when allow/deny passes", async () => {
    mockDbRows.current = [
      {
        id: "ssh-1",
        commandAllow: ["^systemctl\\s+"],
        commandDeny: [],
        commandApprove: ["^systemctl\\s+restart"],
      },
    ];

    const mw = toolApprovalMiddleware({ approvalMode: "auto", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      runId: "run-1",
      userId: "user-1",
      isHeadless: false,
      metadata: { agentSshServerIds: ["ssh-1"] },
    };

    const next = vi.fn(async () => ({ ok: true }));
    await mw.wrapToolCall(
      ctx,
      {
        toolName: "run_ssh_command",
        args: { serverName: "prod", command: "systemctl restart nginx" },
      },
      next,
    );

    expect(mockRunToolApprovalGate).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "run_ssh_command",
        sshPolicy: {
          hasAllowlist: true,
          commandApprove: ["^systemctl\\s+restart"],
        },
      }),
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("blocks sensitive local-shell .env commands BEFORE triggering HITL approval", async () => {
    const mw = toolApprovalMiddleware({ approvalMode: "always", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      runId: "run-1",
      userId: "user-1",
      isHeadless: false,
      metadata: {},
    };

    const next = vi.fn(async () => "should-not-run");
    const res = await mw.wrapToolCall(
      ctx,
      { toolName: "run_local_command", args: { command: "cat .env" } },
      next,
    );

    expect(res).toMatchObject({ ok: false, error: "SENSITIVE_ACCESS_DENIED" });
    expect(mockRunToolApprovalGate).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("blocks forbidden sandbox Python code BEFORE triggering HITL approval", async () => {
    const mw = toolApprovalMiddleware({ approvalMode: "always", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      runId: "run-1",
      userId: "user-1",
      isHeadless: false,
      metadata: {},
    };

    const next = vi.fn(async () => "should-not-run");
    const res = await mw.wrapToolCall(
      ctx,
      {
        toolName: "run_code_in_sandbox",
        args: { language: "python", code_text: "import subprocess\nsubprocess.run(['ls'])" },
      },
      next,
    );

    expect(res).toMatchObject({ ok: false, error: "STATIC_SCAN_BLOCKED" });
    expect(mockRunToolApprovalGate).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });
});
