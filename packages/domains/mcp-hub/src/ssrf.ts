// Outbound URL safety guard for HTTP MCP and OpenAPI requests.
import { NangoError } from "@nango/shared";

const CLOUD_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200",
]);

// SECURITY: Block non-HTTP(S) schemes and cloud metadata endpoints; allow localhost and private LAN services.
export function assertSafeOutboundUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new NangoError("INVALID_STATE", `Invalid outbound URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new NangoError("POLICY_DENIED", `Unsupported URL protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (CLOUD_METADATA_HOSTS.has(host)) {
    throw new NangoError("POLICY_DENIED", `Cloud metadata host blocked by SSRF guard: ${host}`);
  }
  return parsed;
}
