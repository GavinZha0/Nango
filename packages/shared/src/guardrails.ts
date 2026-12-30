// Shared contracts for privacy rules, built-in presets, and sensitive-data guardrails configuration.
import { z } from "zod";

export const PrivacyScopeSchema = z.enum(["input", "tool_result", "output"]);
export type PrivacyScope = z.infer<typeof PrivacyScopeSchema>;

export const PrivacyPresetIdSchema = z.enum([
  "cn_mobile",
  "intl_phone",
  "cn_id_card",
  "bank_card",
  "email",
  "ipv4",
  "credential_format",
]);
export type PrivacyPresetId = z.infer<typeof PrivacyPresetIdSchema>;

export interface PrivacyPresetSpec {
  readonly id: PrivacyPresetId;
  readonly name: string;
  readonly description: string;
  readonly defaultReplacement: string;
  readonly defaultScopes: readonly PrivacyScope[];
  readonly maxMatchLength: number;
  readonly validator?: "luhn" | "cn_id_checksum";
}

export const PRIVACY_PRESET_SPECS: readonly PrivacyPresetSpec[] = [
  {
    id: "cn_mobile",
    name: "Mainland China Mobile",
    description: "11-digit mainland China mobile phone numbers (13x–19x).",
    defaultReplacement: "[PHONE]",
    defaultScopes: ["output"],
    maxMatchLength: 16,
  },
  {
    id: "intl_phone",
    name: "International Phone (E.164)",
    description: "International E.164 phone numbers starting with '+'.",
    defaultReplacement: "[PHONE]",
    defaultScopes: ["output"],
    maxMatchLength: 20,
  },
  {
    id: "cn_id_card",
    name: "Mainland China Resident ID",
    description: "18-digit resident identity numbers verified with ISO 7064 MOD 11-2 checksum.",
    defaultReplacement: "[ID_CARD]",
    defaultScopes: ["output"],
    maxMatchLength: 20,
    validator: "cn_id_checksum",
  },
  {
    id: "bank_card",
    name: "Bank / Payment Card",
    description: "13–19 digit payment card numbers verified with the Luhn checksum.",
    defaultReplacement: "[CARD]",
    defaultScopes: ["output"],
    maxMatchLength: 24,
    validator: "luhn",
  },
  {
    id: "email",
    name: "Email Address",
    description: "Standard email addresses.",
    defaultReplacement: "[EMAIL]",
    defaultScopes: ["output"],
    maxMatchLength: 128,
  },
  {
    id: "ipv4",
    name: "IPv4 Address",
    description: "Valid dotted-quad IPv4 addresses (0–255 per octet).",
    defaultReplacement: "[IP]",
    defaultScopes: ["output"],
    maxMatchLength: 16,
  },
  {
    id: "credential_format",
    name: "Common Credential Formats",
    description: "PEM private keys, JWTs, sk-..., AKIA..., ghp_..., and Slack xox?-... tokens.",
    defaultReplacement: "[REDACTED_CREDENTIAL]",
    defaultScopes: ["input", "output"],
    maxMatchLength: 256,
  },
] as const;

export const SecretDetectionConfigSchema = z.object({
  enabled: z.boolean().default(true),
  action: z.enum(["warn", "redact", "block"]).default("redact"),
});
export type SecretDetectionConfig = z.infer<typeof SecretDetectionConfigSchema>;

export const PrivacyRuleConfigSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, "Rule id must be alphanumeric with - or _"),
    name: z.string().min(1).max(120),
    preset: PrivacyPresetIdSchema.optional(),
    pattern: z.string().min(1).max(512).optional(),
    keywords: z.array(z.string().min(1)).optional(),
    scopes: z.array(PrivacyScopeSchema).min(1),
    action: z.enum(["mask", "block"]).default("mask"),
    replacement: z.string().max(64).optional(),
    maxMatchLength: z.number().int().min(1).max(256).default(64),
    enabled: z.boolean().default(true),
  })
  .superRefine((rule, ctx) => {
    const sources = [
      Boolean(rule.preset),
      Boolean(rule.pattern),
      Boolean(rule.keywords && rule.keywords.length > 0),
    ].filter(Boolean).length;
    if (sources !== 1) {
      ctx.addIssue({
        code: "custom",
        message: "Exactly one of preset, pattern, or non-empty keywords must be provided",
      });
    }
    if (rule.action === "block" && rule.scopes.some((s) => s !== "input")) {
      ctx.addIssue({
        code: "custom",
        message: "Action 'block' is only supported for input scope",
        path: ["action"],
      });
    }
  });
export type PrivacyRuleConfig = z.infer<typeof PrivacyRuleConfigSchema>;

export const SensitiveGuardrailsConfigSchema = z.object({
  secretDetection: SecretDetectionConfigSchema.default({ enabled: true, action: "redact" }),
  rules: z.array(PrivacyRuleConfigSchema).default([]),
});
export type SensitiveGuardrailsConfig = z.infer<typeof SensitiveGuardrailsConfigSchema>;

export const GuardrailsConfigSchema = z.object({
  sensitive: SensitiveGuardrailsConfigSchema.default({
    secretDetection: { enabled: true, action: "redact" },
    rules: [],
  }),
});
export type GuardrailsConfig = z.infer<typeof GuardrailsConfigSchema>;

export const DEFAULT_GUARDRAILS_CONFIG: GuardrailsConfig = GuardrailsConfigSchema.parse({});
