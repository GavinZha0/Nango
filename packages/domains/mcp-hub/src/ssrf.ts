// SSRF outbound URL guard for HTTP MCP and OpenAPI requests.
import { isIP } from "node:net";
import { NangoError } from "@nango/shared";

const ALWAYS_BLOCKED_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200",
]);

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isPrivateHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local")) {
    return true;
  }
  const ipVer = isIP(lower);
  if (ipVer === 4) return isPrivateIpv4(lower);
  if (ipVer === 6) {
    return (
      lower === "::1" ||
      lower.startsWith("fe80:") ||
      lower.startsWith("fc") ||
      lower.startsWith("fd")
    );
  }
  return false;
}

// SECURITY: Block non-HTTP(S) schemes, cloud metadata endpoints, and private networks unless opted in.
export function assertSafeOutboundUrl(rawUrl: string, allowPrivateNetwork = false): URL {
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
  if (ALWAYS_BLOCKED_HOSTS.has(host)) {
    throw new NangoError("POLICY_DENIED", `Cloud metadata host blocked by SSRF guard: ${host}`);
  }
  if (!allowPrivateNetwork && isPrivateHost(host)) {
    throw new NangoError(
      "POLICY_DENIED",
      `Private/loopback host '${host}' blocked by SSRF guard (set allowPrivateNetwork: true to allow)`,
    );
  }
  return parsed;
}
