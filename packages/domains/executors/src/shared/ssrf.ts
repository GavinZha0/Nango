import { NangoError } from "@nango/shared";

const METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200",
]);

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || h === "0.0.0.0" || h.endsWith(".local")) return true;
  if (h.startsWith("127.") || h.startsWith("10.") || h.startsWith("192.168.")) return true;
  if (h.startsWith("169.254.") || h.startsWith("fc") || h.startsWith("fd")) return true;
  const m172 = /^172\.(\d+)\./.exec(h);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

// SECURITY: Block non-HTTP(S) schemes and cloud metadata endpoints; private/LAN hosts require opt-in.
export function assertSafeOutboundUrl(rawUrl: string, allowPrivateNetwork: boolean): URL {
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
  if (!allowPrivateNetwork && isPrivateOrLoopbackHost(host)) {
    throw new NangoError(
      "POLICY_DENIED",
      `Private/loopback host '${host}' blocked (enable allowPrivateNetwork to allow)`,
    );
  }
  return parsed;
}
