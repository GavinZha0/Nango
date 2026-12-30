// Shared external-output sanitizer: strips prompt-injection control tags and redacts known vault secrets.

export const CONTROL_TAG_RE =
  /<\/?(?:system-reminder|system|assistant|user|\|im_start\||\|im_end\|)[^>]*>/gi;

const CONTROL_TAG_TEST_RE =
  /<\/?(?:system-reminder|system|assistant|user|\|im_start\||\|im_end\|)[^>]*>/i;

export function hasControlTag(text: string): boolean {
  return CONTROL_TAG_TEST_RE.test(text);
}

export interface SanitizeOptions {
  redactSecrets?: boolean;
  stripControlTags?: boolean;
}

// SECURITY: Scrub known vault secrets (longest-first) and/or prompt-injection control tags by scenario.
export function sanitizeExternalOutput(
  value: unknown,
  secrets: readonly string[],
  opts?: SanitizeOptions,
): unknown {
  const redactSecrets = opts?.redactSecrets ?? true;
  const stripControlTags = opts?.stripControlTags ?? true;
  if (!redactSecrets && !stripControlTags) return value;

  const sorted = redactSecrets
    ? [...new Set(secrets)].filter((s) => s.length >= 6).sort((a, b) => b.length - a.length)
    : [];
  const scrubString = (str: string): string => {
    let out = stripControlTags ? str.replace(CONTROL_TAG_RE, "[filtered]") : str;
    for (const s of sorted) {
      if (out.includes(s)) out = out.split(s).join("[REDACTED]");
    }
    return out;
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return scrubString(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const rec = v as Record<string, unknown>;
      if (
        rec.type === "image-data" &&
        typeof rec.data === "string" &&
        typeof rec.mediaType === "string"
      ) {
        return v;
      }
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(rec)) {
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  };
  return walk(value);
}
