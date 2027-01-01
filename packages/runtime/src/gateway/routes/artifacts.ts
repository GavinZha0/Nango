import { NangoError, type ArtifactKind } from "@nango/shared";
import type { Hono } from "hono";
import type { GatewayRouteContext } from "../server.js";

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
    return new Response(new Uint8Array(asset.bytes), {
      status: 200,
      headers: {
        "Content-Type": asset.mimeType,
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  });

  app.delete("/api/artifacts/:id", (c) => {
    const deleted = requireStore().delete(c.req.param("id"));
    if (!deleted) {
      throw new NangoError("NOT_FOUND", `Artifact '${c.req.param("id")}' not found.`);
    }
    return c.json({ ok: true });
  });
}
