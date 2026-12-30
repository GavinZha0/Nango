// Privacy rules & input secret-detection engine with checksum validators and save-time ReDoS checks.
import vm from "node:vm";
import {
  NangoError,
  PRIVACY_PRESET_SPECS,
  escapeRegExp,
  type PrivacyPresetId,
  type PrivacyRuleConfig,
  type PrivacyScope,
  type SensitiveGuardrailsConfig,
} from "@nango/shared";
import { MAX_STREAM_HOLD_BACK, computeSecretHoldBack } from "./stream-redactor.js";

const MAX_PATTERN_LENGTH = 512;
const REGEX_SELFTEST_TIMEOUT_MS = 50;
const CHUNK_SIZE = 16_384;

const CN_ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2] as const;
const CN_ID_CHECKSUM = ["1", "0", "X", "9", "8", "7", "6", "5", "4", "3", "2"] as const;

export function isValidCnIdChecksum(raw: string): boolean {
  const s = raw.trim().toUpperCase();
  if (!/^\d{17}[\dX]$/.test(s)) return false;
  const month = Number(s.slice(10, 12));
  const day = Number(s.slice(12, 14));
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    sum += Number(s[i]) * CN_ID_WEIGHTS[i]!;
  }
  return CN_ID_CHECKSUM[sum % 11] === s[17];
}

export function isValidLuhn(raw: string): boolean {
  const digits = raw.replace(/[^0-9]/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (shouldDouble) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

interface PresetRuntimeDef {
  pattern: RegExp;
  validator?: (match: string) => boolean;
  defaultReplacement: string;
  maxMatchLength: number;
}

const PRESET_DEFS: Record<PrivacyPresetId, PresetRuntimeDef> = {
  cn_mobile: {
    pattern: /(?<![0-9])1[3-9]\d{9}(?![0-9])/gu,
    defaultReplacement: "[PHONE]",
    maxMatchLength: 16,
  },
  intl_phone: {
    pattern: /(?<![0-9+])\+[1-9]\d{7,14}(?![0-9])/gu,
    defaultReplacement: "[PHONE]",
    maxMatchLength: 20,
  },
  cn_id_card: {
    pattern:
      /(?<![0-9])\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/gu,
    validator: isValidCnIdChecksum,
    defaultReplacement: "[ID_CARD]",
    maxMatchLength: 20,
  },
  bank_card: {
    pattern: /(?<![0-9])(?:\d[ -]?){12,18}\d(?![0-9])/gu,
    validator: isValidLuhn,
    defaultReplacement: "[CARD]",
    maxMatchLength: 24,
  },
  email: {
    pattern:
      /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}(?![A-Za-z0-9._%+-])/gu,
    defaultReplacement: "[EMAIL]",
    maxMatchLength: 128,
  },
  ipv4: {
    pattern:
      /(?<![0-9.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![0-9.])/gu,
    defaultReplacement: "[IP]",
    maxMatchLength: 16,
  },
  credential_format: {
    pattern:
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]{0,4096}?-----END [A-Z ]*PRIVATE KEY-----|-----BEGIN [A-Z ]*PRIVATE KEY-----|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b|\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/gu,
    defaultReplacement: "[REDACTED_CREDENTIAL]",
    maxMatchLength: 256,
  },
};

// SECURITY: Validate user regexes at save time with 'u' flag and bounded node:vm ReDoS self-test.
export function assertSafeRegexPattern(pattern: string): void {
  if (!pattern || pattern.length > MAX_PATTERN_LENGTH) {
    throw new NangoError(
      "INVALID_STATE",
      `Regex pattern must be between 1 and ${MAX_PATTERN_LENGTH} characters`,
    );
  }
  try {
    // Verify valid JS Unicode regex syntax.
    void new RegExp(pattern, "gu");
  } catch (err) {
    throw new NangoError(
      "INVALID_STATE",
      `Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const samples = [
    `${"a".repeat(20_000)}!`,
    `${"0".repeat(20_000)}X`,
    `${"ab".repeat(10_000)}!`,
    `${"a ".repeat(10_000)}!`,
  ];
  try {
    const script = new vm.Script(
      `const re = new RegExp(${JSON.stringify(pattern)}, "gu"); for (const s of samples) { re.lastIndex = 0; re.test(s); }`,
    );
    const context = vm.createContext({ samples });
    script.runInContext(context, { timeout: REGEX_SELFTEST_TIMEOUT_MS });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    const msg = err instanceof Error ? err.message : String(err);
    if (code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || /timed out/i.test(msg)) {
      throw new NangoError(
        "INVALID_STATE",
        "Regex pattern timed out during ReDoS safety check (catastrophic backtracking)",
      );
    }
    throw new NangoError("INVALID_STATE", `Regex safety check failed: ${msg}`);
  }
}

interface CompiledRule {
  id: string;
  name: string;
  regex: RegExp;
  validator?: (match: string) => boolean;
  action: "mask" | "block";
  replacement: string;
  maxMatchLength: number;
}

function compileRule(rule: PrivacyRuleConfig): CompiledRule | null {
  if (rule.preset) {
    const def = PRESET_DEFS[rule.preset];
    if (!def) return null;
    return {
      id: rule.id,
      name: rule.name,
      regex: new RegExp(def.pattern.source, def.pattern.flags),
      validator: def.validator,
      action: rule.action,
      replacement: rule.replacement?.trim() || def.defaultReplacement,
      maxMatchLength: Math.min(MAX_STREAM_HOLD_BACK, rule.maxMatchLength || def.maxMatchLength),
    };
  }
  if (rule.keywords && rule.keywords.length > 0) {
    const cleaned = [...new Set(rule.keywords.map((k) => k.trim()).filter(Boolean))].sort(
      (a, b) => b.length - a.length,
    );
    if (cleaned.length === 0) return null;
    const longestKw = cleaned[0]!.length;
    return {
      id: rule.id,
      name: rule.name,
      regex: new RegExp(cleaned.map(escapeRegExp).join("|"), "giu"),
      action: rule.action,
      replacement: rule.replacement?.trim() || "[REDACTED]",
      maxMatchLength: Math.min(MAX_STREAM_HOLD_BACK, Math.max(rule.maxMatchLength, longestKw)),
    };
  }
  if (rule.pattern) {
    try {
      return {
        id: rule.id,
        name: rule.name,
        regex: new RegExp(rule.pattern, "gu"),
        action: rule.action,
        replacement: rule.replacement?.trim() || "[REDACTED]",
        maxMatchLength: Math.min(MAX_STREAM_HOLD_BACK, rule.maxMatchLength || 64),
      };
    } catch {
      return null;
    }
  }
  return null;
}

function applyCompiledRuleToString(
  text: string,
  rule: CompiledRule,
  recordMatches?: Array<{
    ruleId: string;
    ruleName: string;
    start: number;
    end: number;
    replacement: string;
  }>,
): { text: string; hitCount: number } {
  if (!text) return { text, hitCount: 0 };

  // Bounded chunking with overlap prevents long-text stalls while preserving boundary matches.
  if (text.length <= CHUNK_SIZE || recordMatches) {
    let hitCount = 0;
    const re = new RegExp(rule.regex.source, rule.regex.flags);
    const out = text.replace(re, (match, ...args) => {
      if (rule.validator && !rule.validator(match)) return match;
      hitCount++;
      if (recordMatches) {
        const offset = args[args.length - 2] as number;
        recordMatches.push({
          ruleId: rule.id,
          ruleName: rule.name,
          start: offset,
          end: offset + match.length,
          replacement: rule.replacement,
        });
      }
      return rule.action === "block" ? match : rule.replacement;
    });
    return { text: out, hitCount };
  }

  const overlap = Math.min(rule.maxMatchLength, 512);
  let totalHits = 0;
  let result = "";
  let pos = 0;
  let carry = "";

  while (pos < text.length) {
    const slice = text.slice(pos, pos + CHUNK_SIZE);
    pos += CHUNK_SIZE;
    const combined = carry + slice;
    const isLast = pos >= text.length;
    const re = new RegExp(rule.regex.source, rule.regex.flags);
    const replaced = combined.replace(re, (match) => {
      if (rule.validator && !rule.validator(match)) return match;
      totalHits++;
      return rule.action === "block" ? match : rule.replacement;
    });
    if (isLast) {
      result += replaced;
      carry = "";
    } else {
      const cut = Math.max(0, replaced.length - overlap);
      result += replaced.slice(0, cut);
      carry = replaced.slice(cut);
    }
  }
  return { text: result, hitCount: totalHits };
}

export interface SensitiveHit {
  ruleId: string;
  ruleName: string;
  action: "mask" | "redact" | "block" | "warn";
  count: number;
}

export interface ApplySensitiveResult {
  text: string;
  blocked: boolean;
  blockReason?: string;
  hits: SensitiveHit[];
}

const compiledRulesCache = new WeakMap<
  SensitiveGuardrailsConfig,
  Map<PrivacyScope, CompiledRule[]>
>();

function getCompiledRulesForScope(
  config: SensitiveGuardrailsConfig,
  scope: PrivacyScope,
): CompiledRule[] {
  let byScope = compiledRulesCache.get(config);
  if (!byScope) {
    byScope = new Map();
    compiledRulesCache.set(config, byScope);
  }
  const cached = byScope.get(scope);
  if (cached) return cached;
  const compiled: CompiledRule[] = [];
  for (const ruleCfg of config.rules) {
    if (!ruleCfg.enabled || !ruleCfg.scopes.includes(scope)) continue;
    const c = compileRule(ruleCfg);
    if (c) compiled.push(c);
  }
  byScope.set(scope, compiled);
  return compiled;
}

export function applySensitiveRules(
  text: string,
  scope: PrivacyScope,
  config: SensitiveGuardrailsConfig,
  secrets: readonly string[] = [],
): ApplySensitiveResult {
  if (!text) return { text, blocked: false, hits: [] };

  let current = text;
  const hits: SensitiveHit[] = [];

  // 1. Input secret detection (known vault secrets + credential formats).
  if (scope === "input" && config.secretDetection.enabled) {
    const action = config.secretDetection.action;
    let secretHitCount = 0;

    // Known vault secrets (longest-first).
    const sortedSecrets = [...new Set(secrets)]
      .filter((s) => s.length >= 6)
      .sort((a, b) => b.length - a.length);
    for (const s of sortedSecrets) {
      if (!current.includes(s)) continue;
      const parts = current.split(s);
      secretHitCount += parts.length - 1;
      if (action === "redact") {
        current = parts.join("[REDACTED]");
      }
    }

    // Common credential formats (sk-..., AKIA..., ghp_..., JWT, PEM private key).
    const credDef = PRESET_DEFS.credential_format;
    const credRe = new RegExp(credDef.pattern.source, credDef.pattern.flags);
    const credReplaced = current.replace(credRe, (match) => {
      secretHitCount++;
      return action === "redact" ? "[REDACTED_CREDENTIAL]" : match;
    });
    if (action === "redact") {
      current = credReplaced;
    }

    if (secretHitCount > 0) {
      hits.push({
        ruleId: "secret-detection",
        ruleName: "Input Secret Detection",
        action,
        count: secretHitCount,
      });
      if (action === "block") {
        return {
          text,
          blocked: true,
          blockReason: "Input blocked: detected a secret or credential in your message.",
          hits,
        };
      }
    }
  }

  // 2. Configured privacy rules matching this scope (cached per config snapshot).
  for (const compiled of getCompiledRulesForScope(config, scope)) {
    const res = applyCompiledRuleToString(current, compiled);
    if (res.hitCount > 0) {
      hits.push({
        ruleId: compiled.id,
        ruleName: compiled.name,
        action: compiled.action,
        count: res.hitCount,
      });
      if (compiled.action === "block" && scope === "input") {
        return {
          text,
          blocked: true,
          blockReason: `Input blocked by privacy rule '${compiled.name}'.`,
          hits,
        };
      }
      current = res.text;
    }
  }

  return { text: current, blocked: false, hits };
}

// Recursively map strings inside values while preserving image-data media payloads untouched.
export function mapStringsDeep(value: unknown, fn: (str: string) => string): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((item) => mapStringsDeep(item, fn));
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (
      rec.type === "image-data" &&
      typeof rec.data === "string" &&
      typeof rec.mediaType === "string"
    ) {
      return value;
    }
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(rec)) {
      out[k] = mapStringsDeep(val, fn);
    }
    return out;
  }
  return value;
}

export function applySensitiveRulesToValue(
  value: unknown,
  scope: PrivacyScope,
  config: SensitiveGuardrailsConfig,
  secrets: readonly string[] = [],
): { value: unknown; hits: SensitiveHit[] } {
  const activeRules = config.rules.filter((r) => r.enabled && r.scopes.includes(scope));
  if (activeRules.length === 0 && (scope !== "input" || !config.secretDetection.enabled)) {
    return { value, hits: [] };
  }
  const hitMap = new Map<string, SensitiveHit>();
  const mapped = mapStringsDeep(value, (str) => {
    const res = applySensitiveRules(str, scope, config, secrets);
    for (const h of res.hits) {
      const prev = hitMap.get(h.ruleId);
      if (prev) prev.count += h.count;
      else hitMap.set(h.ruleId, { ...h });
    }
    return res.text;
  });
  return { value: mapped, hits: [...hitMap.values()] };
}

export function computeSensitiveHoldBack(
  secrets: readonly string[],
  rules: readonly PrivacyRuleConfig[],
): number {
  let maxLen = computeSecretHoldBack(secrets);
  for (const r of rules) {
    if (!r.enabled || !r.scopes.includes("output")) continue;
    const presetMax = r.preset ? (PRESET_DEFS[r.preset]?.maxMatchLength ?? 64) : 0;
    const kwMax = r.keywords?.reduce((m, k) => Math.max(m, k.trim().length), 0) ?? 0;
    const ruleMax = Math.max(r.maxMatchLength, presetMax, kwMax);
    if (ruleMax > maxLen) maxLen = ruleMax;
  }
  return Math.min(MAX_STREAM_HOLD_BACK, maxLen);
}

export interface TestPrivacyResult {
  maskedText: string;
  blocked: boolean;
  blockReason?: string;
  matches: Array<{
    ruleId: string;
    ruleName: string;
    start: number;
    end: number;
    replacement: string;
  }>;
}

export function testPrivacyRules(opts: {
  sampleText: string;
  rules: readonly PrivacyRuleConfig[];
  scope?: PrivacyScope;
}): TestPrivacyResult {
  let current = opts.sampleText;
  const matches: TestPrivacyResult["matches"] = [];
  for (const r of opts.rules) {
    if (opts.scope && !r.scopes.includes(opts.scope)) continue;
    if (r.pattern) assertSafeRegexPattern(r.pattern);
    const compiled = compileRule(r);
    if (!compiled) continue;
    const res = applyCompiledRuleToString(current, compiled, matches);
    if (res.hitCount > 0 && compiled.action === "block") {
      return {
        maskedText: current,
        blocked: true,
        blockReason: `Input would be blocked by rule '${compiled.name}'.`,
        matches,
      };
    }
    current = res.text;
  }
  return { maskedText: current, blocked: false, matches };
}

export function filterValidGuardrailsRules(rules: readonly PrivacyRuleConfig[]): {
  valid: PrivacyRuleConfig[];
  errors: Array<{ ruleId: string; message: string }>;
} {
  const seen = new Set<string>();
  const valid: PrivacyRuleConfig[] = [];
  const errors: Array<{ ruleId: string; message: string }> = [];
  for (const r of rules) {
    if (seen.has(r.id)) {
      errors.push({ ruleId: r.id, message: `Duplicate privacy rule id: '${r.id}'` });
      continue;
    }
    seen.add(r.id);
    if (r.pattern) {
      try {
        assertSafeRegexPattern(r.pattern);
      } catch (err) {
        errors.push({
          ruleId: r.id,
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
    }
    valid.push(r);
  }
  return { valid, errors };
}

export function validateGuardrailsRules(rules: readonly PrivacyRuleConfig[]): void {
  const seen = new Set<string>();
  for (const r of rules) {
    if (seen.has(r.id)) {
      throw new NangoError("INVALID_STATE", `Duplicate privacy rule id: '${r.id}'`);
    }
    seen.add(r.id);
    if (r.pattern) {
      assertSafeRegexPattern(r.pattern);
    }
  }
}

export { PRIVACY_PRESET_SPECS };
