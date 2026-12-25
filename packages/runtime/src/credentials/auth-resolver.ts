// Multi-protocol runtime AuthResolver (Static / OAuth 2.1 PKCE / Client Creds / Token Server)
// with per-credential single-flight refresh and SecretRedactor.
import { createHash, randomBytes } from "node:crypto";
import { NangoError, type CredentialServiceType } from "@nango/shared";
import type { CredentialVault } from "./vault.js";

export interface ResolvedAuth {
  headers: Record<string, string>;
  queryParams: Record<string, string>;
  env: Record<string, string>;
  isPersonal?: boolean;
}

export interface ResolveAuthOptions {
  allowedServiceTypes?: readonly CredentialServiceType[];
  userId?: string;
}

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

const EXPIRY_SKEW_MS = 60_000;
const DEFAULT_TTL_SEC = 300;

export function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export class AuthResolver {
  private readonly vault: CredentialVault;
  private readonly fetchImpl: typeof fetch;
  private readonly tokenCache = new Map<string, CachedToken>();
  private readonly inFlight = new Map<string, Promise<string>>();

  constructor(vault: CredentialVault, fetchImpl: typeof fetch = fetch) {
    this.vault = vault;
    this.fetchImpl = fetchImpl;
  }

  async resolve(idOrName: string, opts?: ResolveAuthOptions): Promise<ResolvedAuth | null> {
    const resolved = this.vault.resolveSecret(idOrName, opts);
    if (!resolved) return null;
    const { record, secret, payload } = resolved;
    const meta = record.metadata;
    const headers: Record<string, string> = {};
    const queryParams: Record<string, string> = {};
    const env: Record<string, string> = {};
    const isPersonal = Boolean(meta.ownerUserId);

    if (record.authType === "none") {
      return { headers, queryParams, env, isPersonal };
    }

    if (record.authType === "api_key") {
      if (meta.queryParamName) queryParams[meta.queryParamName] = secret;
      else if (meta.headerName) headers[meta.headerName] = secret;
      else headers["Authorization"] = `Bearer ${secret}`;
      env[meta.envName ?? "MCP_API_KEY"] = secret;
      return { headers, queryParams, env, isPersonal };
    }

    if (record.authType === "bearer_token") {
      headers[meta.headerName ?? "Authorization"] = meta.headerName ? secret : `Bearer ${secret}`;
      env[meta.envName ?? "MCP_API_KEY"] = secret;
      return { headers, queryParams, env, isPersonal };
    }

    if (record.authType === "basic_auth") {
      const encoded = Buffer.from(`${meta.username ?? ""}:${secret}`, "utf8").toString("base64");
      headers["Authorization"] = `Basic ${encoded}`;
      return { headers, queryParams, env, isPersonal };
    }

    if (record.authType === "oauth_client") {
      const token = await this.resolveWithSingleFlight(record.id, () =>
        this.fetchClientCredentialsToken(meta.tokenUrl, meta.clientId, secret, meta.scopes),
      );
      headers[meta.headerName ?? "Authorization"] = meta.headerName ? token : `Bearer ${token}`;
      env[meta.envName ?? "MCP_API_KEY"] = token;
      return { headers, queryParams, env, isPersonal };
    }

    if (record.authType === "oauth2_pkce") {
      const expiresAtMs = meta.expiresAt ? Date.parse(meta.expiresAt) : Number.POSITIVE_INFINITY;
      let accessToken = payload.accessToken ?? secret;
      if (
        (!accessToken || expiresAtMs - Date.now() < EXPIRY_SKEW_MS) &&
        payload.refreshToken &&
        meta.tokenUrl
      ) {
        accessToken = await this.resolveWithSingleFlight(record.id, async () => {
          const refreshed = await this.refreshOAuthToken(
            meta.tokenUrl!,
            meta.clientId,
            payload.refreshToken!,
          );
          const nextExpiry = new Date(Date.now() + refreshed.expiresInSec * 1000).toISOString();
          this.vault.updateSecretPayload(
            record.id,
            {
              accessToken: refreshed.accessToken,
              ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
            },
            { expiresAt: nextExpiry },
          );
          return refreshed;
        });
      }
      if (!accessToken) {
        throw new NangoError(
          "INVALID_STATE",
          `OAuth credential '${record.name}' has no valid access token; re-authorize in Credentials`,
        );
      }
      headers[meta.headerName ?? "Authorization"] = meta.headerName
        ? accessToken
        : `Bearer ${accessToken}`;
      env[meta.envName ?? "MCP_API_KEY"] = accessToken;
      return { headers, queryParams, env, isPersonal };
    }

    if (record.authType === "token_server") {
      const token = await this.resolveWithSingleFlight(record.id, () =>
        this.fetchTokenServerToken(meta.tokenUrl, secret, meta.tokenField, meta.ttlSec),
      );
      headers[meta.headerName ?? "Authorization"] = meta.headerName ? token : `Bearer ${token}`;
      env[meta.envName ?? "MCP_API_KEY"] = token;
      return { headers, queryParams, env, isPersonal };
    }

    return { headers, queryParams, env, isPersonal };
  }

  invalidate(credentialId: string): void {
    this.tokenCache.delete(credentialId);
  }

  // CONTRACT: Deduplicates concurrent token exchanges/refreshes for the same credential.
  private async resolveWithSingleFlight(
    credentialId: string,
    fetcher: () => Promise<{ accessToken: string; expiresInSec: number }>,
  ): Promise<string> {
    const cached = this.tokenCache.get(credentialId);
    if (cached && cached.expiresAtMs - Date.now() > EXPIRY_SKEW_MS) {
      return cached.token;
    }
    const existing = this.inFlight.get(credentialId);
    if (existing) return existing;

    const promise = fetcher()
      .then(({ accessToken, expiresInSec }) => {
        this.tokenCache.set(credentialId, {
          token: accessToken,
          expiresAtMs: Date.now() + expiresInSec * 1000,
        });
        return accessToken;
      })
      .finally(() => {
        this.inFlight.delete(credentialId);
      });

    this.inFlight.set(credentialId, promise);
    return promise;
  }

  private async fetchClientCredentialsToken(
    tokenUrl: string | undefined,
    clientId: string | undefined,
    clientSecret: string,
    scopes?: string[],
  ): Promise<{ accessToken: string; expiresInSec: number }> {
    if (!tokenUrl || !clientId) {
      throw new NangoError(
        "INVALID_STATE",
        "OAuth client_credentials requires tokenUrl & clientId",
      );
    }
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      ...(scopes?.length ? { scope: scopes.join(" ") } : {}),
    });
    const res = await this.fetchImpl(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new NangoError("UPSTREAM_ERROR", `OAuth token request failed (${res.status})`);
    }
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      throw new NangoError("UPSTREAM_ERROR", "OAuth token response missing access_token");
    }
    return { accessToken: data.access_token, expiresInSec: data.expires_in ?? DEFAULT_TTL_SEC };
  }

  private async refreshOAuthToken(
    tokenUrl: string,
    clientId: string | undefined,
    refreshToken: string,
  ): Promise<{ accessToken: string; refreshToken?: string; expiresInSec: number }> {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      ...(clientId ? { client_id: clientId } : {}),
    });
    const res = await this.fetchImpl(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new NangoError("UPSTREAM_ERROR", `OAuth refresh failed (${res.status})`);
    }
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new NangoError("UPSTREAM_ERROR", "OAuth refresh response missing access_token");
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresInSec: data.expires_in ?? DEFAULT_TTL_SEC,
    };
  }

  private async fetchTokenServerToken(
    tokenUrl: string | undefined,
    secret: string,
    tokenField = "access_token",
    ttlSec = DEFAULT_TTL_SEC,
  ): Promise<{ accessToken: string; expiresInSec: number }> {
    if (!tokenUrl) {
      throw new NangoError("INVALID_STATE", "Token server credential requires tokenUrl");
    }
    const headers: Record<string, string> = { accept: "application/json" };
    if (secret) headers["Authorization"] = `Bearer ${secret}`;
    const res = await this.fetchImpl(tokenUrl, { method: "POST", headers });
    if (!res.ok) {
      throw new NangoError("UPSTREAM_ERROR", `Token server failed (${res.status})`);
    }
    const data = (await res.json()) as Record<string, unknown>;
    const token = data[tokenField] ?? data.token ?? data.access_token;
    if (typeof token !== "string" || !token) {
      throw new NangoError("UPSTREAM_ERROR", `Token server response missing '${tokenField}'`);
    }
    const expiresIn = typeof data.expires_in === "number" ? data.expires_in : ttlSec;
    return { accessToken: token, expiresInSec: expiresIn };
  }
}

const CONTROL_TAG_RE =
  /<\/?(?:system-reminder|system|assistant|user|\|im_start\||\|im_end\|)[^>]*>/gi;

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
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v)) {
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  };
  return walk(value);
}
