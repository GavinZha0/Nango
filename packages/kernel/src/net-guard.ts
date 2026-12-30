// Unified outbound URL & fetch SSRF guard (blocks non-HTTP(S) schemes & cloud metadata; allows localhost/LAN).
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { NangoError } from "@nango/shared";

const CLOUD_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.internal",
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 5;
const SAFE_CROSS_ORIGIN_HEADERS = new Set([
  "accept",
  "accept-language",
  "content-type",
  "user-agent",
]);
const CREDENTIAL_HEADER_RE =
  /(?:^|-)(?:auth|authorization|cookie|token|key|secret|credential)(?:$|-)/i;

export interface LookupAddress {
  address: string;
  family: number;
}

export interface SafeFetchOptions {
  fetchImpl?: typeof fetch;
  lookupImpl?: (hostname: string) => Promise<LookupAddress[]>;
  skipDnsCheck?: boolean;
  maxRedirects?: number;
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseIpv6ToGroups(raw: string): number[] | null {
  const withoutZone = raw.split("%")[0] ?? raw;
  const ip = withoutZone.toLowerCase();
  if (!ip.includes(":")) return null;

  const halves = ip.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(halves[0] ?? "");
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1] ?? "");
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  // Cloud instance metadata link-local range (AWS/GCP/Azure/ECS IMDS: 169.254.0.0/16).
  if (a === 169 && b === 254) return true;
  // Alibaba Cloud metadata endpoint (100.100.100.200).
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

export function isBlockedMetadataIp(rawIp: string): boolean {
  const bare =
    rawIp
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  const v4 = parseIpv4(bare);
  if (v4) {
    return isBlockedIpv4Octets(v4[0], v4[1], v4[2], v4[3]);
  }
  const groups = parseIpv6ToGroups(bare);
  if (!groups) return false;
  // AWS IPv6 IMDS (fd00:ec2::/32).
  if (groups[0] === 0xfd00 && groups[1] === 0x0ec2) return true;
  // IPv4-mapped IPv6 (::ffff:0:0/96) and IPv4-compatible IPv6 (::/96).
  const isV4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (isV4Mapped) {
    const hi = groups[6]!;
    const lo = groups[7]!;
    return isBlockedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
  }
  return false;
}

// SECURITY: Block non-HTTP(S) schemes and cloud metadata endpoints (incl. encoded IP literals);
// localhost and private LAN services remain allowed.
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
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (CLOUD_METADATA_HOSTS.has(host) || isBlockedMetadataIp(host)) {
    throw new NangoError("POLICY_DENIED", `Cloud metadata host blocked by SSRF guard: ${host}`);
  }
  return parsed;
}

export function assertSafeResponseUrl(res: Response): void {
  if (res.url) assertSafeOutboundUrl(res.url);
}

async function assertSafeHostnameResolution(
  hostname: string,
  lookupImpl: (h: string) => Promise<LookupAddress[]>,
): Promise<void> {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!bare || isIP(bare) !== 0) return;
  const records = await lookupImpl(bare);
  for (const rec of records) {
    if (isBlockedMetadataIp(rec.address)) {
      throw new NangoError(
        "POLICY_DENIED",
        `Outbound host '${bare}' resolved to cloud metadata address '${rec.address}' (blocked by SSRF guard)`,
      );
    }
  }
}

export async function safeFetch(
  input: string | URL,
  init?: RequestInit,
  opts?: SafeFetchOptions,
): Promise<Response> {
  const baseFetch = opts?.fetchImpl ?? fetch;
  const shouldResolveDns = !opts?.skipDnsCheck;
  const lookupImpl =
    opts?.lookupImpl ??
    (async (h: string) => (await dnsLookup(h, { all: true })) as LookupAddress[]);
  const maxRedirects = opts?.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const callerWantsManualRedirect = init?.redirect === "manual";

  let currentUrl = typeof input === "string" ? input : input.toString();
  let currentInit: RequestInit = { ...init, redirect: "manual" };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = assertSafeOutboundUrl(currentUrl);
    if (shouldResolveDns) {
      await assertSafeHostnameResolution(parsed.hostname, lookupImpl);
    }

    const res = await baseFetch(parsed, currentInit);

    if (!REDIRECT_STATUSES.has(res.status)) {
      assertSafeResponseUrl(res);
      return res;
    }

    const location = res.headers.get("location");
    if (!location || callerWantsManualRedirect) {
      return res;
    }

    if (hop === maxRedirects) {
      throw new NangoError(
        "POLICY_DENIED",
        `Outbound request exceeded max redirects (${maxRedirects})`,
      );
    }

    const nextUrl = new URL(location, parsed);
    const crossOrigin = nextUrl.origin !== parsed.origin;
    const prevHeaders = new Headers(currentInit.headers);
    let nextHeaders: Headers;
    if (crossOrigin) {
      // SECURITY: Never leak request bodies (e.g. OAuth client_secret on 307/308) across origins.
      if (currentInit.body !== undefined && currentInit.body !== null) {
        throw new NangoError(
          "POLICY_DENIED",
          `Cross-origin redirect to '${nextUrl.origin}' rejected for request carrying a body`,
        );
      }
      // SECURITY: Never leak credentials or custom auth headers across origins on redirect.
      for (const key of prevHeaders.keys()) {
        if (CREDENTIAL_HEADER_RE.test(key)) {
          throw new NangoError(
            "POLICY_DENIED",
            `Cross-origin redirect to '${nextUrl.origin}' rejected for request carrying credential header '${key}'`,
          );
        }
      }
      nextHeaders = new Headers();
      for (const [key, val] of prevHeaders.entries()) {
        if (SAFE_CROSS_ORIGIN_HEADERS.has(key.toLowerCase())) {
          nextHeaders.set(key, val);
        }
      }
    } else {
      nextHeaders = prevHeaders;
    }

    const method = (currentInit.method ?? "GET").toUpperCase();
    const downgradeToGet =
      res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST");

    currentUrl = nextUrl.toString();
    currentInit = {
      ...currentInit,
      headers: nextHeaders,
      ...(downgradeToGet ? { method: "GET", body: undefined } : {}),
      redirect: "manual",
    };
  }

  throw new NangoError(
    "POLICY_DENIED",
    `Outbound request exceeded max redirects (${maxRedirects})`,
  );
}

export function createSafeFetch(opts?: SafeFetchOptions): typeof fetch {
  return (input: string | URL | Request, init?: RequestInit) => {
    if (input instanceof Request) {
      const mergedInit: RequestInit = {
        method: input.method,
        headers: input.headers,
        body: input.body,
        signal: input.signal,
        ...init,
      };
      return safeFetch(input.url, mergedInit, opts);
    }
    return safeFetch(input, init, opts);
  };
}
