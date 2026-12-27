// URL template resolution and outbound SSRF guard (blocks non-HTTP(S) & cloud metadata; allows LAN).
import { NangoError } from "@nango/shared";

const METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200",
]);

export function stripTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function resolveTemplateUrl(urlTemplate: string, agentId: string): string {
  const clean = urlTemplate.trim();
  if (!clean) {
    throw new NangoError("INVALID_STATE", "External endpoint urlTemplate is empty");
  }
  if (!clean.includes("{agentId}")) {
    return stripTrailingSlash(clean);
  }
  const encoded = encodeURIComponent(agentId);
  return stripTrailingSlash(clean.replaceAll("{agentId}", encoded));
}

// SECURITY: Block non-HTTP(S) schemes and cloud metadata endpoints; localhost and private LAN are allowed.
export function assertSafeOutboundUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new NangoError("INVALID_STATE", `Invalid external endpoint URL: '${rawUrl}'`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new NangoError(
      "POLICY_DENIED",
      `Unsupported URL protocol '${parsed.protocol}' (only http/https allowed)`,
    );
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (METADATA_HOSTS.has(host) || host.startsWith("fd00:ec2::")) {
    throw new NangoError("POLICY_DENIED", `Blocked cloud metadata endpoint: '${host}'`);
  }
  return parsed;
}

export function assertSafeResponseUrl(res: Response): void {
  if (res.url) assertSafeOutboundUrl(res.url);
}
