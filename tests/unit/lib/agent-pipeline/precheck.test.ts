import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockRunToolApprovalGate,
  mockRecordInterceptionLog,
  mockDbRows,
  mockLocalShellEnabled,
  mockResolveAcrossRoots,
  mockPrecheckDownloadPolicy,
  mockScanCodeAst,
} = vi.hoisted(() => ({
  mockRunToolApprovalGate: vi.fn(async () => ({ proceed: true as const })),
  mockRecordInterceptionLog: vi.fn(async () => {}),
  mockDbRows: { current: [] as unknown[] },
  mockLocalShellEnabled: { current: true },
  mockResolveAcrossRoots: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(
    async () => ({ ok: true, absPath: "/space/ok.txt", relPath: "ok.txt" }),
  ),
  mockPrecheckDownloadPolicy: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown> | null>>(
    async () => null,
  ),
  mockScanCodeAst: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []),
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

vi.mock("@/lib/host-files/jail.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/host-files/jail.server")>();
  return {
    ...actual,
    resolveAcrossRoots: (...args: unknown[]) => mockResolveAcrossRoots(...args),
  };
});

vi.mock("@/lib/host-files/download-runtime-tools", () => ({
  precheckDownloadPolicy: (...args: unknown[]) => mockPrecheckDownloadPolicy(...args),
}));

vi.mock("@/lib/sandbox/code-ast-scan", () => ({
  scanCodeAst: (...args: unknown[]) => mockScanCodeAst(...args),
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
    mockResolveAcrossRoots.mockResolvedValue({
      ok: true,
      absPath: "/space/ok.txt",
      relPath: "ok.txt",
    });
    mockPrecheckDownloadPolicy.mockResolvedValue(null);
    mockScanCodeAst.mockResolvedValue([]);
  });

  it("blocks SSH commandDeny BEFORE triggering HITL approval", async () => {
    mockDbRows.current = [
      {
        id: "ssh-1",
        commandAllow: ["^uptime$", "^rm "],
        commandDeny: ["^rm\\s+-rf"],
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

  it("forwards resolved sshPolicy (hasAllowlist) to HITL gate when allow/deny passes", async () => {
    mockDbRows.current = [
      {
        id: "ssh-1",
        commandAllow: ["^systemctl\\s+"],
        commandDeny: [],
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
        args: { serverName: "prod", command: "systemctl status nginx" },
      },
      next,
    );

    expect(mockRunToolApprovalGate).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "run_ssh_command",
        sshPolicy: {
          hasAllowlist: true,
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

  it("blocks run_local_command BEFORE HITL approval when local shell is disabled", async () => {
    mockLocalShellEnabled.current = false;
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
      { toolName: "run_local_command", args: { command: "echo hi" } },
      next,
    );

    expect(res).toMatchObject({ ok: false, error: "LOCAL_SHELL_DISABLED" });
    expect(mockRunToolApprovalGate).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expect(mockRecordInterceptionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "tool_risk",
        policyName: "Local Shell Guard (DISABLED)",
        toolName: "run_local_command",
      }),
    );
  });

  it("blocks write SQL on read-only DataSource BEFORE HITL approval", async () => {
    mockDbRows.current = [
      {
        id: "ds-1",
        enabled: true,
        provider: "postgres",
        readOnly: true,
        tableAllowlist: null,
        tableDenylist: [],
      },
    ];

    const mw = toolApprovalMiddleware({ approvalMode: "auto", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      runId: "run-1",
      userId: "user-1",
      isHeadless: false,
      metadata: { agentDataSourceIds: ["ds-1"] },
    };

    const next = vi.fn(async () => "should-not-run");
    const res = await mw.wrapToolCall(
      ctx,
      {
        toolName: "extract_dataset_by_sql",
        args: {
          data_source_name: "prod_ro",
          dataset_name: "d1",
          sql_text: "DELETE FROM users WHERE id = 1",
        },
      },
      next,
    );

    expect(res).toMatchObject({
      ok: false,
      error: { code: "WRITE_NOT_ALLOWED" },
    });
    expect(mockRunToolApprovalGate).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expect(mockRecordInterceptionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "tool_risk",
        policyName: "Data Source SQL Policy (WRITE_NOT_ALLOWED)",
        toolName: "extract_dataset_by_sql",
      }),
    );
  });

  it("blocks denied SQL table BEFORE HITL approval", async () => {
    mockDbRows.current = [
      {
        id: "ds-1",
        enabled: true,
        provider: "postgres",
        readOnly: true,
        tableAllowlist: null,
        tableDenylist: ["users_pii"],
      },
    ];

    const mw = toolApprovalMiddleware({ approvalMode: "always", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      runId: "run-1",
      userId: "user-1",
      isHeadless: false,
      metadata: { agentDataSourceIds: ["ds-1"] },
    };

    const next = vi.fn(async () => "should-not-run");
    const res = await mw.wrapToolCall(
      ctx,
      {
        toolName: "extract_dataset_by_sql",
        args: {
          data_source_name: "prod_ro",
          dataset_name: "d1",
          sql_text: "SELECT * FROM users_pii",
        },
      },
      next,
    );

    expect(res).toMatchObject({
      ok: false,
      error: { code: "TABLE_DENIED" },
    });
    expect(mockRunToolApprovalGate).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("forwards sqlPolicy (isWrite) to HITL gate when SQL policy passes", async () => {
    mockDbRows.current = [
      {
        id: "ds-1",
        enabled: true,
        provider: "postgres",
        readOnly: false,
        tableAllowlist: null,
        tableDenylist: [],
      },
    ];

    const mw = toolApprovalMiddleware({ approvalMode: "auto", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      runId: "run-1",
      userId: "user-1",
      isHeadless: false,
      metadata: { agentDataSourceIds: ["ds-1"] },
    };

    const next = vi.fn(async () => ({ ok: true }));
    await mw.wrapToolCall(
      ctx,
      {
        toolName: "extract_dataset_by_sql",
        args: {
          data_source_name: "prod_rw",
          dataset_name: "d1",
          sql_text: "SELECT REPLACE(name, 'a', 'b') FROM users WHERE action = 'delete'",
        },
      },
      next,
    );

    expect(mockRunToolApprovalGate).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "extract_dataset_by_sql",
        sqlPolicy: { isWrite: false },
      }),
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("blocks write_file on read-only extra root BEFORE HITL approval", async () => {
    mockResolveAcrossRoots.mockResolvedValueOnce({
      ok: false,
      error: "READ_ONLY_MOUNT",
      message: "Workspace is configured as read-only (ro).",
    });

    const mw = toolApprovalMiddleware({ approvalMode: "auto", exemptTools: new Set() });
    const ctx: MiddlewareContext = {
      runId: "run-1",
      userId: "user-1",
      isHeadless: false,
      metadata: {},
    };

    const next = vi.fn(async () => "should-not-run");
    const res = await mw.wrapToolCall(
      ctx,
      { toolName: "write_file", args: { path: "/docs/readonly.md", content: "x" } },
      next,
    );

    expect(res).toMatchObject({ ok: false, error: "READ_ONLY_MOUNT" });
    expect(mockRunToolApprovalGate).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("blocks move_file when destination escapes jail BEFORE HITL approval", async () => {
    mockResolveAcrossRoots
      .mockResolvedValueOnce({ ok: true, absPath: "/space/a.txt", relPath: "a.txt" })
      .mockResolvedValueOnce({
        ok: false,
        error: "PATH_ESCAPE",
        message: "Path is outside all authorized workspaces.",
      });

    const mw = toolApprovalMiddleware({ approvalMode: "auto", exemptTools: new Set() });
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
        toolName: "move_file",
        args: { source_path: "a.txt", destination_path: "/etc/passwd" },
      },
      next,
    );

    expect(res).toMatchObject({ ok: false, error: "PATH_ESCAPE" });
    expect(mockRunToolApprovalGate).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("blocks download_file violating static policy BEFORE HITL approval", async () => {
    mockPrecheckDownloadPolicy.mockResolvedValueOnce({
      ok: false,
      error: "BAD_URL",
      message: 'Only https:// URLs can be downloaded (got "http:").',
    });

    const mw = toolApprovalMiddleware({ approvalMode: "auto", exemptTools: new Set() });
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
        toolName: "download_file",
        args: { url: "http://example.com/a.txt", target_path: "a.txt" },
      },
      next,
    );

    expect(res).toMatchObject({ ok: false, error: "BAD_URL" });
    expect(mockRunToolApprovalGate).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("memoizes scanCodeStatic so precheck + in-tool scan only parses WASM AST once", async () => {
    const { scanCodeStatic } = await import("@/lib/sandbox/static-scan");
    const code = "x = 1 + 2\nprint(x)\n# unique-memo-test";
    const first = await scanCodeStatic(code, "python");
    const second = await scanCodeStatic(code, "python");

    expect(first.passed).toBe(true);
    expect(second.passed).toBe(true);
    expect(mockScanCodeAst).toHaveBeenCalledTimes(1);
  });
});
