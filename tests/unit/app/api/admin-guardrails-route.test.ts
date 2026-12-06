import { describe, it, expect, vi, beforeEach } from "vitest";

const { getSessionMock, loadAllConfigsMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  loadAllConfigsMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/auth/auth-instance", () => ({
  getSession: getSessionMock,
}));

vi.mock("@/lib/db", async () => {
  const { createDrizzleMock } = await import("tests/unit/helpers");
  return { db: createDrizzleMock() };
});

vi.mock("@/lib/agent-pipeline/guardrail-service", () => ({
  loadAllGuardrailConfigs: vi.fn().mockResolvedValue(undefined),
  getGuardrailConfigCache: vi.fn().mockReturnValue({
    safetyPolicies: [],
    loaded: true,
  }),
  invalidateGuardrailCache: vi.fn(),
  generateCustomRuleName: vi.fn().mockReturnValue("custom_rule_abc123"),
  DEFAULT_SAFETY_POLICIES: [],
}));

vi.mock("@/lib/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config")>();
  return {
    ...actual,
    updateConfig: vi.fn().mockResolvedValue(undefined),
    loadAllConfigs: loadAllConfigsMock,
  };
});

import { GET, PATCH } from "@/app/api/admin/guardrails/route";
import { db } from "@/lib/db";
import { createMockRequest, type MockDrizzleDb } from "tests/unit/helpers";
import { ADMIN_USER, createMockSession } from "tests/unit/fixtures";

const dbMock = db as unknown as MockDrizzleDb;

describe("API /api/admin/guardrails", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.$reset();
    getSessionMock.mockResolvedValue(createMockSession(ADMIN_USER));
  });

  it("GET returns posture, runtimeStatus, 24h count, and interception logs", async () => {
    const interceptionLogs = [
      {
        id: 1,
        runId: "run-123",
        stage: "tool_call",
        category: "tool_risk",
        action: "block",
        severity: "high",
        toolName: "run_ssh_command",
        payload: { command: "rm -rf /" },
        createdAt: new Date(),
        agentName: "Search Agent",
        userName: "Admin",
      },
    ];

    dbMock._chain.from.mockResolvedValueOnce([]);
    dbMock._chain.limit.mockResolvedValueOnce(interceptionLogs);
    dbMock._chain.where.mockResolvedValueOnce([{ count: 73 }]);

    const req = createMockRequest("/api/admin/guardrails");
    const res = await GET(req, { params: Promise.resolve({}) });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.interceptionLogs).toHaveLength(1);
    expect(data.interceptionLogs[0].category).toBe("tool_risk");
    expect(data.interceptions24h).toBe(73);
    expect(data.runtimeStatus).toMatchObject({
      sandboxMode: expect.stringMatching(/^(service|wasm)$/),
      localShellEnabled: expect.any(Boolean),
      approvalTimeoutSeconds: expect.any(Number),
      isDesktop: expect.any(Boolean),
    });
  });

  it("PATCH creates/updates safety policies and guardrail configs", async () => {
    dbMock._chain.limit.mockResolvedValueOnce([]);

    const req = createMockRequest("/api/admin/guardrails", {
      method: "PATCH",
      body: {
        configs: [{ key: "guardrail.input_injection.enabled", value: "false" }],
        safetyPolicy: {
          displayName: "My Custom Regex",
          category: "output_redaction",
          policyType: "regex",
          action: "redact",
          severity: "high",
        },
      },
    });

    const res = await PATCH(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);

    expect(db.insert).toHaveBeenCalledTimes(2);
    expect(loadAllConfigsMock).toHaveBeenCalledTimes(1);
  });

  it("PATCH normalizes keyword_list strings into deduplicated string arrays", async () => {
    const req = createMockRequest("/api/admin/guardrails", {
      method: "PATCH",
      body: {
        safetyPolicy: {
          displayName: "Output Keyword Masking",
          category: "topic_guard",
          policyType: "keyword_list",
          scope: "output",
          action: "redact",
          severity: "high",
          policyConfig: {
            keywords: " alpha, beta \n alpha , ",
            replacement: "[MASKED]",
          },
        },
      },
    });

    const res = await PATCH(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(200);
    expect(dbMock._chain.values).toHaveBeenCalledWith(
      expect.objectContaining({
        policyType: "keyword_list",
        scope: "output",
        action: "redact",
        policyConfig: {
          keywords: ["alpha", "beta"],
          replacement: "[MASKED]",
        },
      }),
    );
  });

  it("PATCH rejects block or warn actions on output and global policies with 400", async () => {
    const req = createMockRequest("/api/admin/guardrails", {
      method: "PATCH",
      body: {
        safetyPolicy: {
          displayName: "Invalid Output Block",
          category: "topic_guard",
          policyType: "regex",
          scope: "output",
          action: "block",
          severity: "high",
          policyConfig: { pattern: "forbidden" },
        },
      },
    });

    const res = await PATCH(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(400);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("PATCH rejects empty keyword_list policies with 400", async () => {
    const req = createMockRequest("/api/admin/guardrails", {
      method: "PATCH",
      body: {
        safetyPolicy: {
          displayName: "Empty Keywords",
          category: "topic_guard",
          policyType: "keyword_list",
          scope: "input",
          action: "block",
          severity: "medium",
          policyConfig: { keywords: " , , " },
        },
      },
    });

    const res = await PATCH(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(400);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("PATCH rejects removed input_blacklist and output_blacklist categories with 400", async () => {
    const req = createMockRequest("/api/admin/guardrails", {
      method: "PATCH",
      body: {
        safetyPolicy: {
          displayName: "Legacy Blacklist",
          category: "input_blacklist",
          policyType: "keyword_list",
          scope: "input",
          action: "block",
          policyConfig: { keywords: ["bad"] },
        },
      },
    });

    const res = await PATCH(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(400);
  });

  it("PATCH rejects input_injection policies outside input scope with 400", async () => {
    const req = createMockRequest("/api/admin/guardrails", {
      method: "PATCH",
      body: {
        safetyPolicy: {
          displayName: "Invalid Output Injection",
          category: "input_injection",
          policyType: "regex",
          scope: "output",
          action: "redact",
          severity: "high",
          policyConfig: { pattern: "ignore instructions" },
        },
      },
    });

    const res = await PATCH(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(400);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("PATCH still allows model_eval policies with output scope and block action", async () => {
    const req = createMockRequest("/api/admin/guardrails", {
      method: "PATCH",
      body: {
        safetyPolicy: {
          name: "ai_moderation_output",
          displayName: "AI Moderation Guard (output)",
          category: "model_eval",
          policyType: "model_eval",
          scope: "output",
          action: "block",
          severity: "high",
          policyConfig: { mode: "api", credentialId: "cred-1", modelId: "omni-moderation-latest" },
        },
      },
    });

    const res = await PATCH(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(200);
  });
});
