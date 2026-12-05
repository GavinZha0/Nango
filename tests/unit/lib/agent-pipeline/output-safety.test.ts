import { describe, it, expect, vi, beforeEach } from "vitest";

const { getGuardrailConfigCacheMock, mockConfigs } = vi.hoisted(() => ({
  getGuardrailConfigCacheMock: vi.fn(),
  mockConfigs: {} as Record<string, boolean>,
}));

vi.mock("@/lib/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config")>();
  return {
    ...actual,
    getConfigBoolean: (key: string, defaultValue: boolean) =>
      key in mockConfigs ? mockConfigs[key]! : defaultValue,
  };
});

vi.mock("@/lib/agent-pipeline/guardrail-service", () => ({
  getGuardrailConfigCache: getGuardrailConfigCacheMock,
}));

import {
  DEFAULT_REDACTION_RULES,
  getActiveRedactionRules,
  redactSensitiveText,
  SlidingWindowRedactor,
  SseStreamRedactor,
  type RedactionRule,
} from "@/lib/agent-pipeline/output-safety";

describe("Agent Pipeline — Output Safety & Stream Redaction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(mockConfigs)) delete mockConfigs[k];
    getGuardrailConfigCacheMock.mockReturnValue({
      safetyPolicies: [],
      loaded: false,
    });
  });

  describe("Default Redaction Rules & redactSensitiveText", () => {
    it("redacts Chinese mobile numbers and ID cards with masking", () => {
      const input = "Contact 13812345678 or ID 110101199001011234 for details";
      const output = redactSensitiveText(input, DEFAULT_REDACTION_RULES);

      expect(output).toContain("138****5678");
      expect(output).toContain("110101********1234");
    });

    it("redacts US phone numbers and credit card numbers", () => {
      const input = "Call (555) 123-4567 or charge 4111-2222-3333-4444";
      const output = redactSensitiveText(input, DEFAULT_REDACTION_RULES);

      expect(output).toContain("(555) ***-4567");
      expect(output).toContain("4111-****-****-4444");
    });

    it("redacts API keys, AWS access keys and Bearer tokens", () => {
      const input =
        "Keys: sk-abcdefghijklmnopqrstuvwxyz123456, AKIA1234567890ABCDEF, Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.token123";
      const output = redactSensitiveText(input, DEFAULT_REDACTION_RULES);

      expect(output).toContain("[REDACTED_API_KEY]");
      expect(output).toContain("[REDACTED_AWS_KEY]");
      expect(output).toContain("Bearer [REDACTED_TOKEN]");
      expect(output).not.toContain("sk-abc");
    });

    it("calls onRedact callback with detected snippet and rule name", () => {
      const detected: Array<{ name: string; snippet: string }> = [];
      const onRedact = (rule: RedactionRule, snippet: string) => {
        detected.push({ name: rule.name, snippet });
      };

      redactSensitiveText(
        "Found email testuser@example.com and sk-abcdefghijklmnopqrstuvwxyz123456",
        DEFAULT_REDACTION_RULES,
        onRedact,
      );

      expect(detected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "email" }),
          expect.objectContaining({ name: "openai_api_key" }),
        ]),
      );
    });
  });

  describe("Dynamic DB Rule Loading (getActiveRedactionRules)", () => {
    it("falls back to DEFAULT_REDACTION_RULES when DB cache is not loaded yet", () => {
      getGuardrailConfigCacheMock.mockReturnValue({
        loaded: false,
        safetyPolicies: [],
      });

      const rules = getActiveRedactionRules();
      expect(rules).toEqual(DEFAULT_REDACTION_RULES);
    });

    it("returns empty array when DB cache is loaded and all output/global redact rules are disabled", () => {
      getGuardrailConfigCacheMock.mockReturnValue({
        loaded: true,
        safetyPolicies: [
          {
            name: "chinese_phone_redact",
            scope: "output",
            action: "redact",
            enabled: false,
            policyType: "regex",
            policyConfig: { pattern: "\\d{11}", replacement: "***" },
          },
          {
            name: "input_rule",
            scope: "input",
            action: "block",
            enabled: true,
            policyType: "regex",
            policyConfig: { pattern: "bad" },
          },
        ],
      });

      expect(getActiveRedactionRules()).toEqual([]);
      expect(redactSensitiveText("Call 13812345678")).toBe("Call 13812345678");
    });

    it("returns empty array when guardrail.output_redaction.enabled is false", () => {
      mockConfigs["guardrail.output_redaction.enabled"] = false;
      expect(getActiveRedactionRules()).toEqual([]);
      expect(redactSensitiveText("My key sk-proj-123456789012345678901234")).toBe(
        "My key sk-proj-123456789012345678901234",
      );
    });

    it("loads both output and global redact regex rules while ignoring global block rules", () => {
      getGuardrailConfigCacheMock.mockReturnValue({
        loaded: true,
        safetyPolicies: [
          {
            name: "custom_token_redact",
            scope: "output",
            action: "redact",
            enabled: true,
            policyType: "regex",
            policyConfig: {
              pattern: "SECRET_[A-Z0-9]{8}",
              replacement: "[CONFIDENTIAL_TOKEN]",
            },
          },
          {
            name: "llm_api_key_redact",
            scope: "global",
            action: "redact",
            enabled: true,
            policyType: "regex",
            policyConfig: {
              pattern: "sk-[a-zA-Z0-9_-]{20,}",
              replacement: "[REDACTED_API_KEY]",
            },
          },
          {
            name: "default_prohibited_terms",
            scope: "global",
            action: "block",
            enabled: true,
            policyType: "regex",
            policyConfig: {
              pattern: "rm -rf /",
            },
          },
        ],
      });

      const rules = getActiveRedactionRules();
      expect(rules.map((r) => r.name)).toEqual(["custom_token_redact", "llm_api_key_redact"]);

      const result = redactSensitiveText(
        "Token SECRET_ABC12345 and sk-proj-123456789012345678901234",
        rules,
      );
      expect(result).toBe("Token [CONFIDENTIAL_TOKEN] and [REDACTED_API_KEY]");
    });

    it("compiles keyword_list output and global redact rules with regex escaping and longest-first matching", () => {
      getGuardrailConfigCacheMock.mockReturnValue({
        loaded: true,
        safetyPolicies: [
          {
            id: 7,
            name: "internal_keywords",
            displayName: "Internal Keywords",
            category: "topic_guard",
            severity: "medium",
            scope: "output",
            action: "redact",
            enabled: true,
            policyType: "keyword_list",
            policyConfig: {
              keywords: ["secret", "secret_prod", "c++(internal)"],
              replacement: "[INTERNAL]",
            },
          },
          {
            id: 8,
            name: "global_keywords",
            displayName: "Global Keywords",
            category: "secret_leak",
            severity: "critical",
            scope: "global",
            action: "redact",
            enabled: true,
            policyType: "keyword_list",
            policyConfig: {
              keywords: "project_omega, project_zeta",
              replacement: "[CODENAME]",
            },
          },
          {
            name: "empty_regex_skipped",
            scope: "output",
            action: "redact",
            enabled: true,
            policyType: "regex",
            policyConfig: { pattern: "" },
          },
          {
            name: "empty_keywords_skipped",
            scope: "output",
            action: "redact",
            enabled: true,
            policyType: "keyword_list",
            policyConfig: { keywords: [] },
          },
        ],
      });

      const rules = getActiveRedactionRules();
      expect(rules.map((r) => r.name)).toEqual(["internal_keywords", "global_keywords"]);
      expect(rules[0]).toMatchObject({
        policyId: 7,
        displayName: "Internal Keywords",
        category: "topic_guard",
        policyType: "keyword_list",
        severity: "medium",
      });
      expect(rules[1]).toMatchObject({
        policyId: 8,
        displayName: "Global Keywords",
        category: "secret_leak",
        policyType: "keyword_list",
        severity: "critical",
      });

      const output = redactSensitiveText(
        "Leaked SECRET_PROD, c++(internal), and Project_Omega in response.",
        rules,
      );
      expect(output).toBe("Leaked [INTERNAL], [INTERNAL], and [CODENAME] in response.");
    });
  });

  describe("SlidingWindowRedactor (Streaming Pass-Through)", () => {
    it("buffers small chunks and flushes redacted text across chunk boundaries", () => {
      const redactor = new SlidingWindowRedactor(60, DEFAULT_REDACTION_RULES);

      // Push secret in multiple split chunks across boundaries
      const part1 = "Your secret API key is: sk-abc";
      const part2 = "defghijklmnopqrstuvwxyz123456 for authorization.";
      const part3 = " Please keep it safe!";

      let streamOutput = "";
      streamOutput += redactor.push(part1);
      streamOutput += redactor.push(part2);
      streamOutput += redactor.push(part3);
      streamOutput += redactor.flush();

      expect(streamOutput).toContain("[REDACTED_API_KEY]");
      expect(streamOutput).not.toContain("sk-abcdef");
    });
  });

  describe("SseStreamRedactor (CopilotKit Protocol Aware)", () => {
    it("processes TEXT_MESSAGE_CONTENT, TEXT_MESSAGE_END and [DONE] events with masking", () => {
      const redactor = new SseStreamRedactor(DEFAULT_REDACTION_RULES);

      const chunk1 =
        'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"msg-1","delta":"Here is your phone number: 1391234"}\n\n' +
        'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"msg-1","delta":"5678 and key sk-abcdefghijklmnopqrstuvwxyz123456"}\n\n';

      const chunk2 = 'data: {"type":"TEXT_MESSAGE_END"}\n\n' + "data: [DONE]\n\n";

      let processed = redactor.processChunk(chunk1);
      processed += redactor.processChunk(chunk2);
      processed += redactor.flush();

      expect(processed).toContain("139****5678");
      expect(processed).toContain("[REDACTED_API_KEY]");
      expect(processed).not.toContain("13912345678");
    });

    it("processes REASONING_MESSAGE_CONTENT and REASONING_MESSAGE_END streams", () => {
      const redactor = new SseStreamRedactor(DEFAULT_REDACTION_RULES);

      const chunk =
        'data: {"type":"REASONING_MESSAGE_CONTENT","messageId":"reason-1","delta":"Thinking: user card is 4111-2222-3333-4444"}\n\n' +
        'data: {"type":"REASONING_MESSAGE_END"}\n\n';

      let processed = redactor.processChunk(chunk);
      processed += redactor.flush();

      expect(processed).toContain("4111-****-****-4444");
      expect(processed).not.toContain("4111-2222-3333-4444");
    });

    it("passes through unknown SSE events and invalid JSON safely", () => {
      const redactor = new SseStreamRedactor(DEFAULT_REDACTION_RULES);

      const rawChunk =
        ": ping heartbeat\n" +
        'data: {"type":"CUSTOM_PING_EVENT","timestamp":123456}\n\n' +
        "data: {invalid-json-payload\n\n";

      const processed = redactor.processChunk(rawChunk);
      expect(processed).toContain("ping heartbeat");
      expect(processed).toContain("CUSTOM_PING_EVENT");
      expect(processed).toContain("{invalid-json-payload");
    });
  });
});
