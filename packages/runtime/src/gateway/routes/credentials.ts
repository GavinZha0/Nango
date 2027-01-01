import { assertSafeOutboundUrl, safeFetch } from "@nango/kernel";
import {
  CONFIG_DEFAULTS,
  CreateCredentialRequestSchema,
  CredentialServiceTypeSchema,
  ProbeCredentialRequestSchema,
  UnlockCredentialsRequestSchema,
  UpdateCredentialRequestSchema,
  isNangoError,
} from "@nango/shared";
import type { Hono } from "hono";
import type { CredentialVault } from "../../credentials/vault.js";
import { DEFAULT_PROVIDER_BASE_URLS } from "../../llm/provider.js";
import type { GatewayRouteContext } from "../server.js";

async function probeLlmModels(opts: {
  baseUrl: string;
  secret?: string;
  provider?: string;
  apiProtocol?: string;
}): Promise<{ ok: boolean; models: string[]; error?: string }> {
  const endpoint = `${opts.baseUrl.replace(/\/+$/, "")}/models`;
  try {
    assertSafeOutboundUrl(endpoint);
  } catch (err) {
    return {
      ok: false,
      models: [],
      error: err instanceof Error ? err.message : "Blocked outbound URL",
    };
  }
  const isAnthropic =
    opts.apiProtocol === "anthropic" ||
    (!opts.apiProtocol && opts.provider?.toLowerCase() === "anthropic");
  try {
    const res = await safeFetch(endpoint, {
      headers: {
        ...(opts.secret
          ? isAnthropic
            ? { "x-api-key": opts.secret, "anthropic-version": "2023-06-01" }
            : { authorization: `Bearer ${opts.secret}` }
          : isAnthropic
            ? { "anthropic-version": "2023-06-01" }
            : {}),
        accept: "application/json",
      },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      return { ok: false, models: [], error: `HTTP ${res.status} from ${endpoint}` };
    }
    const json = (await res.json().catch(() => null)) as {
      data?: Array<{ id?: string }>;
      models?: Array<{ name?: string; id?: string }>;
    } | null;
    const rawIds = [
      ...(json?.data?.map((m) => m.id) ?? []),
      ...(json?.models?.map((m) => m.id ?? m.name) ?? []),
    ].filter((id): id is string => typeof id === "string" && id.length > 0);
    return { ok: true, models: [...new Set(rawIds)].sort() };
  } catch (err) {
    return {
      ok: false,
      models: [],
      error: err instanceof Error ? err.message : "Connection failed",
    };
  }
}

export function registerCredentialRoutes(app: Hono, ctx: GatewayRouteContext): void {
  app.get("/api/config", (c) => {
    if (!ctx.config) return c.json({ error: "Config store not mounted" }, 503);
    return c.json({
      values: ctx.config.getAll(),
      previousValues: ctx.config.getPreviousValues(),
      defaults: CONFIG_DEFAULTS,
    });
  });

  app.patch("/api/config", async (c) => {
    if (!ctx.config) return c.json({ error: "Config store not mounted" }, 503);
    if (ctx.getRequestIdentity(c)?.role !== "admin") {
      return c.json(
        { code: "POLICY_DENIED", error: "Admin access required to modify config" },
        403,
      );
    }
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
    }
    const values = ctx.config.patch(body as Record<string, unknown>);
    ctx.kernel.security.setAuthorizedPaths(ctx.config.getAuthorizedPaths());
    return c.json({ ok: true, values, previousValues: ctx.config.getPreviousValues() });
  });

  app.get("/api/credentials", (c) => {
    if (!ctx.vault) return c.json({ error: "Credential vault not mounted" }, 503);
    const st = c.req.query("serviceType");
    const parsed = st ? CredentialServiceTypeSchema.safeParse(st) : null;
    return c.json({
      items: ctx.vault.list(parsed?.success ? parsed.data : undefined, ctx.getRequestUserId(c)),
    });
  });

  app.post("/api/credentials", async (c) => {
    if (!ctx.vault) return c.json({ error: "Credential vault not mounted" }, 503);
    const parsed = CreateCredentialRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        { code: "INVALID_STATE", error: parsed.error.issues[0]?.message ?? "Invalid credential" },
        400,
      );
    }
    const identity = ctx.getRequestIdentity(c);
    const userId = identity?.userId ?? ctx.getRequestUserId(c);
    const isAdmin = identity?.role === "admin";
    const ownerUserId = parsed.data.metadata?.ownerUserId;
    if (!ownerUserId && !isAdmin) {
      return c.json(
        { code: "POLICY_DENIED", error: "Admin access required to create shared credentials" },
        403,
      );
    }
    if (ownerUserId && ownerUserId !== userId) {
      return c.json(
        { code: "POLICY_DENIED", error: "Cannot create personal credential for another user" },
        403,
      );
    }
    try {
      return c.json({ item: ctx.vault.create(parsed.data) }, 201);
    } catch (err) {
      return c.json(
        { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
        409,
      );
    }
  });

  app.patch("/api/credentials/:id", async (c) => {
    if (!ctx.vault) return c.json({ error: "Credential vault not mounted" }, 503);
    const parsed = UpdateCredentialRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        { code: "INVALID_STATE", error: parsed.error.issues[0]?.message ?? "Invalid update" },
        400,
      );
    }
    const identity = ctx.getRequestIdentity(c);
    const userId = identity?.userId ?? ctx.getRequestUserId(c);
    const isAdmin = identity?.role === "admin";
    const existing = ctx.vault.getPublic(c.req.param("id"), userId);
    if (existing && !existing.metadata.ownerUserId && !isAdmin) {
      return c.json(
        { code: "POLICY_DENIED", error: "Admin access required to modify shared credentials" },
        403,
      );
    }
    try {
      return c.json({
        item: ctx.vault.update(c.req.param("id"), parsed.data, userId),
      });
    } catch (err) {
      const status = isNangoError(err)
        ? err.code === "NOT_FOUND"
          ? 404
          : err.code === "POLICY_DENIED"
            ? 403
            : 409
        : 409;
      return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
    }
  });

  app.delete("/api/credentials/:id", (c) => {
    if (!ctx.vault) return c.json({ error: "Credential vault not mounted" }, 503);
    const identity = ctx.getRequestIdentity(c);
    const userId = identity?.userId ?? ctx.getRequestUserId(c);
    const isAdmin = identity?.role === "admin";
    const existing = ctx.vault.getPublic(c.req.param("id"), userId);
    if (existing && !existing.metadata.ownerUserId && !isAdmin) {
      return c.json(
        { code: "POLICY_DENIED", error: "Admin access required to delete shared credentials" },
        403,
      );
    }
    ctx.vault.delete(c.req.param("id"), userId);
    return c.json({ ok: true });
  });

  // SECURITY: Explicit timed unlock requires re-verifying the caller's own login password.
  app.post("/api/credentials/unlock", async (c) => {
    if (!ctx.vault) return c.json({ error: "Credential vault not mounted" }, 503);
    const parsed = UnlockCredentialsRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ code: "INVALID_STATE", error: "Password is required" }, 400);
    }
    const identity = ctx.getRequestIdentity(c);
    const userId = identity?.userId ?? ctx.getRequestUserId(c);
    const { ipAddress, userAgent } = ctx.getClientMeta(c);
    const ipKey = `unlock:ip:${ipAddress ?? "unknown"}`;
    const userKey = `unlock:user:${userId}:${ipAddress ?? "unknown"}`;
    const rateKeys = [userKey, ipKey];

    const limit = ctx.authRateLimiter.check(rateKeys);
    if (!limit.allowed) {
      ctx.recordAuditLog({
        category: "auth",
        action: "login_locked",
        actorUserId: userId,
        actorEmail: identity?.email,
        actorName: identity?.displayName,
        outcome: "failure",
        ipAddress,
        userAgent,
        detail: `Credential unlock rate limited (${limit.retryAfterSec}s)`,
      });
      c.header("Retry-After", String(limit.retryAfterSec));
      return c.json(
        {
          code: "RATE_LIMITED",
          error: "Too many failed attempts. Please try again later.",
          retryAfterSec: limit.retryAfterSec,
        },
        429,
      );
    }

    try {
      ctx.auth.verifyPassword(parsed.data.password, userId);
    } catch {
      ctx.authRateLimiter.recordFailure(rateKeys);
      return c.json({ code: "POLICY_DENIED", error: "Invalid password" }, 401);
    }
    ctx.authRateLimiter.reset([userKey]);
    return c.json({
      secrets: ctx.vault.unlockAll(userId, { includeShared: identity?.role === "admin" }),
      ttlSec: 300,
    });
  });

  // Server-side LLM endpoint connectivity test & live /models discovery (secret never logged).
  app.post("/api/credentials/probe", async (c) => {
    const parsed = ProbeCredentialRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        { ok: false, models: [], error: parsed.error.issues[0]?.message ?? "Invalid URL" },
        400,
      );
    }
    const { baseUrl, secret, provider, apiProtocol } = parsed.data;
    try {
      assertSafeOutboundUrl(baseUrl);
    } catch (err) {
      return c.json(
        { ok: false, models: [], error: err instanceof Error ? err.message : "Blocked URL" },
        400,
      );
    }
    return c.json(await probeLlmModels({ baseUrl, secret, provider, apiProtocol }));
  });

  // Fetch live /models for a stored LLM credential (decrypted strictly server-side).
  app.get("/api/credentials/:id/models", async (c) => {
    if (!ctx.vault) return c.json({ ok: false, models: [], error: "Vault not mounted" }, 503);
    let resolved: ReturnType<CredentialVault["resolveSecret"]>;
    try {
      resolved = ctx.vault.resolveSecret(c.req.param("id"), {
        allowedServiceTypes: ["llm"],
        userId: ctx.getRequestUserId(c),
      });
    } catch (err) {
      return c.json(
        { ok: false, models: [], error: err instanceof Error ? err.message : "Access denied" },
        403,
      );
    }
    if (!resolved) {
      return c.json({ ok: false, models: [], error: "LLM credential not found" }, 404);
    }
    const { record, secret } = resolved;
    const baseUrl =
      record.metadata.baseUrl || DEFAULT_PROVIDER_BASE_URLS[record.provider.toLowerCase()];
    if (!baseUrl) {
      return c.json({ ok: false, models: [], error: "No Base URL configured on credential" });
    }
    return c.json(
      await probeLlmModels({
        baseUrl,
        secret: secret || undefined,
        provider: record.provider,
        apiProtocol: record.metadata.apiProtocol,
      }),
    );
  });
}
