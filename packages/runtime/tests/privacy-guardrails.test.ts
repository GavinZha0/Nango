import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GuardrailsConfig } from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  applySensitiveRules,
  applySensitiveRulesToValue,
  assertSafeRegexPattern,
  computeSensitiveHoldBack,
  createRuntime,
  isValidCnIdChecksum,
  isValidLuhn,
  testPrivacyRules,
} from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-privacy-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("G4 sensitive data protection & privacy rules engine", () => {
  it("validates CN resident ID and bank card checksums to avoid false positives", () => {
    expect(isValidCnIdChecksum("11010519491231002X")).toBe(true);
    expect(isValidCnIdChecksum("110105194912310021")).toBe(false);
    expect(isValidLuhn("4532-0151-1283-0366")).toBe(true);
    expect(isValidLuhn("4532-0151-1283-0367")).toBe(false);

    const res = testPrivacyRules({
      sampleText:
        "Valid ID 11010519491231002X, fake ID 110105194912310021, card 4532-0151-1283-0366, fake 4532-0151-1283-0367",
      rules: [
        {
          id: "cn-id",
          name: "CN ID",
          preset: "cn_id_card",
          scopes: ["output"],
          action: "mask",
          maxMatchLength: 20,
          enabled: true,
        },
        {
          id: "card",
          name: "Bank Card",
          preset: "bank_card",
          scopes: ["output"],
          action: "mask",
          maxMatchLength: 24,
          enabled: true,
        },
      ],
    });
    expect(res.maskedText).toBe(
      "Valid ID [ID_CARD], fake ID 110105194912310021, card [CARD], fake 4532-0151-1283-0367",
    );
    expect(res.matches).toHaveLength(2);
  });

  it("handles input secret detection (redact & block), tool_result masking, keywords, and ReDoS rejection", () => {
    // Redact pasted sk-... on input
    const redactRes = applySensitiveRules("Please test sk-live-ABCDEF1234567890123456", "input", {
      secretDetection: { enabled: true, action: "redact" },
      rules: [],
    });
    expect(redactRes.blocked).toBe(false);
    expect(redactRes.text).toBe("Please test [REDACTED_CREDENTIAL]");
    expect(redactRes.hits).toHaveLength(1);

    // Block pasted sk-... when action=block
    const blockRes = applySensitiveRules("Key: sk-live-ABCDEF1234567890123456", "input", {
      secretDetection: { enabled: true, action: "block" },
      rules: [],
    });
    expect(blockRes.blocked).toBe(true);

    // tool_result scoped keyword rule masks nested object values
    const toolRes = applySensitiveRulesToValue(
      { rows: [{ project: "Project-Apollo-Ultra", note: "safe" }] },
      "tool_result",
      {
        secretDetection: { enabled: true, action: "redact" },
        rules: [
          {
            id: "codenames",
            name: "Codenames",
            keywords: ["Project-Apollo", "Project-Apollo-Ultra"],
            scopes: ["tool_result"],
            action: "mask",
            replacement: "[CODENAME]",
            maxMatchLength: 32,
            enabled: true,
          },
        ],
      },
    );
    expect(toolRes.value).toEqual({ rows: [{ project: "[CODENAME]", note: "safe" }] });

    // Hold-back incorporates active output rule maxMatchLength
    expect(
      computeSensitiveHoldBack(
        [],
        [
          {
            id: "emp",
            name: "Emp",
            pattern: "\\bEMP-\\d{6}\\b",
            scopes: ["output"],
            action: "mask",
            maxMatchLength: 16,
            enabled: true,
          },
        ],
      ),
    ).toBe(16);

    // Catastrophic ReDoS pattern rejected at save time
    expect(() => assertSafeRegexPattern("(a+)+$")).toThrow(/ReDoS|timed out/i);
  });

  it("persists policies.yaml preserving comments, enforces 409 concurrency, member 403, and redacts session export", async () => {
    const rootDir = makeTemp();
    const spaceDir = join(rootDir, "space");
    mkdirSync(join(spaceDir, "config"), { recursive: true });
    writeFileSync(
      join(spaceDir, "config", "policies.yaml"),
      "# Keep this operator comment\ndefaultAllowWrites: false\nblockedPaths:\n  - ~/.kube\n",
      "utf8",
    );

    const rt = await createRuntime({
      homeDir: rootDir,
      spaceDir,
      dataDir: join(rootDir, "data"),
      watchWorkspace: false,
      startTriggers: false,
    });

    try {
      const { token: adminToken, user: admin } = rt.auth.setup({
        email: "admin@example.com",
        displayName: "Admin",
        password: "AdminPassword123!",
      });
      const member = rt.auth.createUser({
        email: "member@example.com",
        displayName: "Member",
        tempPassword: "TempPassword123!",
        role: "member",
      });
      const memberToken = rt.auth.changePassword(
        member.userId,
        "TempPassword123!",
        "MemberPassword123!",
      ).token;

      // GET current guardrails & version
      const getRes = await rt.gateway.app.request("/api/security/guardrails", {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(getRes.status).toBe(200);
      const initial = (await getRes.json()) as {
        guardrails: GuardrailsConfig;
        version: string;
        presets: unknown[];
        readOnly: boolean;
      };
      expect(initial.readOnly).toBe(false);
      expect(initial.presets.length).toBe(7);

      // Member cannot PUT or test
      const memberPut = await rt.gateway.app.request("/api/security/guardrails", {
        method: "PUT",
        headers: { authorization: `Bearer ${memberToken}`, "content-type": "application/json" },
        body: JSON.stringify({ guardrails: initial.guardrails, version: initial.version }),
      });
      expect(memberPut.status).toBe(403);

      // Admin PUT with ReDoS regex -> 400
      const badPut = await rt.gateway.app.request("/api/security/guardrails", {
        method: "PUT",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          version: initial.version,
          guardrails: {
            sensitive: {
              secretDetection: { enabled: true, action: "redact" },
              rules: [
                {
                  id: "evil",
                  name: "Evil",
                  pattern: "(a+)+$",
                  scopes: ["output"],
                  action: "mask",
                  maxMatchLength: 32,
                  enabled: true,
                },
              ],
            },
          },
        }),
      });
      expect(badPut.status).toBe(400);

      // Admin PUT valid output rule
      const nextGuardrails: GuardrailsConfig = {
        sensitive: {
          secretDetection: { enabled: true, action: "redact" },
          rules: [
            {
              id: "cn-mobile",
              name: "Mainland China Mobile",
              preset: "cn_mobile",
              scopes: ["output"],
              action: "mask",
              replacement: "[PHONE]",
              maxMatchLength: 16,
              enabled: true,
            },
          ],
        },
      };
      const okPut = await rt.gateway.app.request("/api/security/guardrails", {
        method: "PUT",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ guardrails: nextGuardrails, version: initial.version }),
      });
      expect(okPut.status).toBe(200);

      // Verify comments and existing keys in policies.yaml are preserved
      const yamlContent = readFileSync(join(spaceDir, "config", "policies.yaml"), "utf8");
      expect(yamlContent).toContain("# Keep this operator comment");
      expect(yamlContent).toContain("~/.kube");
      expect(yamlContent).toContain("cn-mobile");

      // Missing version -> 400 Bad Request (cannot bypass 409 optimistic concurrency check)
      const noVersionPut = await rt.gateway.app.request("/api/security/guardrails", {
        method: "PUT",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ guardrails: nextGuardrails }),
      });
      expect(noVersionPut.status).toBe(400);

      // Stale version -> 409 Conflict
      const conflictPut = await rt.gateway.app.request("/api/security/guardrails", {
        method: "PUT",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ guardrails: nextGuardrails, version: initial.version }),
      });
      expect(conflictPut.status).toBe(409);

      // Hand-edited policies.yaml with unsafe regex drops only the bad rule and reports it on /api/security/map
      const policyFile = join(spaceDir, "config", "policies.yaml");
      writeFileSync(
        policyFile,
        [
          "guardrails:",
          "  sensitive:",
          "    secretDetection: { enabled: true, action: redact }",
          "    rules:",
          "      - id: good-rule",
          "        name: Good Rule",
          "        preset: cn_mobile",
          "        scopes: [output]",
          "        action: mask",
          "        enabled: true",
          "      - id: bad-redos",
          "        name: Bad ReDoS",
          '        pattern: "(a+)+$"',
          "        scopes: [output]",
          "        action: mask",
          "        enabled: true",
        ].join("\n"),
        "utf8",
      );
      const reloaded = rt.workspace.reload();
      expect(reloaded.policies.guardrails.sensitive.rules.map((r) => r.id)).toEqual(["good-rule"]);
      expect(reloaded.errors.some((e) => e.message.includes("bad-redos"))).toBe(true);

      // Standalone security_audit_event (blocked input without a run) surfaces in audit & 24h map hits
      rt.kernel.store.history.appendSecurityAuditEvent({
        userId: admin.userId,
        nodeId: "ingress.sensitive",
        action: "block",
        ruleOrGuard: "secret-detection",
        summary: "Blocked input (Input Secret Detection, 1x)",
      });

      const mapRes = await rt.gateway.app.request("/api/security/map", {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(mapRes.status).toBe(200);
      const mapBody = (await mapRes.json()) as {
        nodes: Array<{ id: string; summary: string; hits24h: number }>;
      };
      const ingressNode = mapBody.nodes.find((n) => n.id === "ingress.sensitive");
      expect(ingressNode?.summary).toContain("1 rule failed to load");
      expect(ingressNode?.hits24h).toBeGreaterThanOrEqual(1);

      const auditRes = await rt.gateway.app.request(
        "/api/security/audit?nodeId=ingress.sensitive&action=block",
        { headers: { authorization: `Bearer ${adminToken}` } },
      );
      expect(auditRes.status).toBe(200);
      const auditBody = (await auditRes.json()) as {
        events: Array<{ action: string; ruleOrGuard: string | null }>;
      };
      expect(
        auditBody.events.some((e) => e.action === "block" && e.ruleOrGuard === "secret-detection"),
      ).toBe(true);

      // Session export masks phone number using saved output rule
      const ses = rt.kernel.store.createSession({
        userId: admin.userId,
        activeAgentId: "assistant",
        title: "Export test",
      });
      const task = rt.kernel.store.createTask({
        sessionId: ses.id,
        agentId: "assistant",
        title: "Call user",
        goal: "Check phone",
      });
      const run = rt.kernel.store.createRun({
        taskId: task.id,
        executorKind: "builtin",
        agentId: "assistant",
      });
      rt.kernel.store.appendRunEvent(run.id, 1, "text.message", {
        role: "assistant",
        text: "Contact 13812345678 for details.",
      });

      const exportRes = await rt.gateway.app.request(`/api/sessions/${ses.id}/export`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(exportRes.status).toBe(200);
      const md = await exportRes.text();
      expect(md).not.toContain("13812345678");
      expect(md).toContain("[PHONE]");
    } finally {
      await rt.stop();
    }
  });
});
