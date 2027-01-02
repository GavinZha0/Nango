import { isAllowedArtifactShareTtl, NangoError, type ArtifactKind } from "@nango/shared";
import type { Context, Hono } from "hono";
import type { GatewayRouteContext } from "../server.js";

// SECURITY: Capability URL landing & asset responses must never leak tokens via Referer, cache, or framing.
const SHARE_SECURITY_HEADERS: Record<string, string> = {
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

function applyHeaders(c: Context, headers: Record<string, string>): void {
  for (const [k, v] of Object.entries(headers)) c.header(k, v);
}

function buildAssetResponse(
  asset: { bytes: Buffer; mimeType: string },
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(new Uint8Array(asset.bytes), {
    status: 200,
    headers: {
      "Content-Type": asset.mimeType,
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      ...extraHeaders,
    },
  });
}

// Public, unauthenticated read-only routes for LAN capability share links (registered before auth gate).
export function registerPublicArtifactShareRoutes(app: Hono, ctx: GatewayRouteContext): void {
  const checkRateLimit = (c: Context): { key: string; blocked: Response | null } => {
    const ip = ctx.getClientMeta(c).ipAddress ?? "unknown";
    const key = `share:${ip}`;
    const check = ctx.authRateLimiter.check([key]);
    if (!check.allowed) {
      applyHeaders(c, SHARE_SECURITY_HEADERS);
      c.header("Retry-After", String(check.retryAfterSec));
      return {
        key,
        blocked: c.json({ code: "RATE_LIMITED", error: "Too many requests" }, 429),
      };
    }
    return { key, blocked: null };
  };

  app.get("/api/share/:token", (c) => {
    applyHeaders(c, SHARE_SECURITY_HEADERS);
    if (!ctx.artifacts || !ctx.isLanSharingEnabled()) {
      return c.json({ code: "NOT_FOUND", error: "Share link not found or expired." }, 404);
    }
    const { key, blocked } = checkRateLimit(c);
    if (blocked) return blocked;

    const snapshot = ctx.artifacts.resolveShare(c.req.param("token"));
    if (!snapshot) {
      ctx.authRateLimiter.recordFailure([key]);
      return c.json({ code: "NOT_FOUND", error: "Share link not found or expired." }, 404);
    }
    return c.json(snapshot);
  });

  app.get("/api/share/:token/assets/:filename", (c) => {
    if (!ctx.artifacts || !ctx.isLanSharingEnabled()) {
      applyHeaders(c, SHARE_SECURITY_HEADERS);
      return c.json({ code: "NOT_FOUND", error: "Share asset not found." }, 404);
    }
    const { key, blocked } = checkRateLimit(c);
    if (blocked) return blocked;

    const asset = ctx.artifacts.readSharedAsset(c.req.param("token"), c.req.param("filename"));
    if (!asset) {
      ctx.authRateLimiter.recordFailure([key]);
      applyHeaders(c, SHARE_SECURITY_HEADERS);
      return c.json({ code: "NOT_FOUND", error: "Share asset not found." }, 404);
    }
    return buildAssetResponse(asset, {
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "Cache-Control": "private, no-store",
    });
  });
}

export function registerArtifactRoutes(app: Hono, ctx: GatewayRouteContext): void {
  const requireStore = () => {
    if (!ctx.artifacts) {
      throw new NangoError("INVALID_STATE", "Artifact store is not configured.");
    }
    return ctx.artifacts;
  };

  app.get("/api/artifacts", (c) => {
    const store = requireStore();
    const folder = c.req.query("folder")?.trim() || undefined;
    const query = c.req.query("q")?.trim() || undefined;
    const kind = (c.req.query("kind")?.trim() || undefined) as ArtifactKind | undefined;
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    return c.json({ items: store.list({ folder, query, kind, sessionId }) });
  });

  app.get("/api/artifacts/folders", (c) => {
    return c.json({ folders: requireStore().listFolders() });
  });

  app.post("/api/artifacts/save", async (c) => {
    const store = requireStore();
    const userId = ctx.getRequestUserId(c);
    const body = (await c.req.json().catch(() => null)) as {
      sessionId?: unknown;
      itemId?: unknown;
      revision?: unknown;
      folder?: unknown;
      title?: unknown;
    } | null;
    if (
      !body ||
      typeof body.sessionId !== "string" ||
      typeof body.itemId !== "string" ||
      typeof body.revision !== "number"
    ) {
      throw new NangoError(
        "INVALID_STATE",
        "sessionId, itemId, and numeric revision are required.",
      );
    }
    const result = store.saveFromCanvas({
      sessionId: body.sessionId,
      userId,
      itemId: body.itemId,
      revision: body.revision,
      folder: typeof body.folder === "string" ? body.folder : undefined,
      title: typeof body.title === "string" ? body.title : undefined,
    });
    return c.json(result, result.created ? 201 : 200);
  });

  app.get("/api/artifacts/:id", (c) => {
    const store = requireStore();
    const id = c.req.param("id");
    const rawVer = c.req.query("version");
    const version = rawVer ? Number(rawVer) : undefined;
    if (rawVer && (!Number.isInteger(version) || (version ?? 0) < 1)) {
      throw new NangoError("INVALID_STATE", "Invalid version query parameter.");
    }
    const detail = store.get(id, version);
    if (!detail) {
      throw new NangoError("NOT_FOUND", `Artifact '${id}' not found.`);
    }
    return c.json(detail);
  });

  app.get("/api/artifacts/:id/assets/:filename", (c) => {
    const store = requireStore();
    const asset = store.readAsset(c.req.param("id"), c.req.param("filename"));
    if (!asset) {
      throw new NangoError("NOT_FOUND", "Artifact asset not found.");
    }
    return buildAssetResponse(asset);
  });

  app.get("/api/artifacts/:id/shares", (c) => {
    const store = requireStore();
    if (!ctx.isLanSharingEnabled()) {
      return c.json({ enabled: false, items: [] });
    }
    return c.json({ enabled: true, items: store.listShares(c.req.param("id")) });
  });

  app.post("/api/artifacts/:id/shares", async (c) => {
    const store = requireStore();
    if (!ctx.isLanSharingEnabled()) {
      throw new NangoError("POLICY_DENIED", "Sharing is disabled on loopback-only servers.");
    }
    const userId = ctx.getRequestUserId(c);
    const body = (await c.req.json().catch(() => null)) as {
      version?: unknown;
      ttlSec?: unknown;
    } | null;
    if (
      !body ||
      typeof body.version !== "number" ||
      !Number.isInteger(body.version) ||
      body.version < 1 ||
      !isAllowedArtifactShareTtl(body.ttlSec)
    ) {
      throw new NangoError("INVALID_STATE", "Valid version and ttlSec are required.");
    }
    const { share, token } = store.createShare({
      artifactId: c.req.param("id"),
      version: body.version,
      ttlSec: body.ttlSec,
      userId,
    });
    const path = `/s/${encodeURIComponent(token)}`;
    const url = ctx.buildShareUrl(c, path);
    return c.json({ share, token, path, url }, 201);
  });

  app.delete("/api/shares/:shareId", (c) => {
    const store = requireStore();
    const revoked = store.revokeShare(c.req.param("shareId"));
    if (!revoked) {
      throw new NangoError("NOT_FOUND", "Share link not found.");
    }
    return c.json({ ok: true });
  });

  app.delete("/api/artifacts/:id", (c) => {
    const deleted = requireStore().delete(c.req.param("id"));
    if (!deleted) {
      throw new NangoError("NOT_FOUND", `Artifact '${c.req.param("id")}' not found.`);
    }
    return c.json({ ok: true });
  });
}
