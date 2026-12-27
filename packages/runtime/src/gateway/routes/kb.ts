import type { Hono } from "hono";
import {
  commitKbByStagingId,
  commitStagedKb,
  stageGitHubKbUrl,
  stageLocalKbFiles,
  type KbConflictResolution,
  type KbUploadFile,
} from "../../kb/importer.js";
import {
  deleteKbDir,
  deleteKbPath,
  readKbFile,
  readKbFileRaw,
  renameKbPath,
  saveKbIndex,
  writeKbAssetFile,
  writeKbTextFile,
} from "../../kb/writer.js";
import type { GatewayRouteContext } from "../server.js";

export function registerKbRoutes(app: Hono, ctx: GatewayRouteContext): void {
  app.post("/api/workspace/kb/import/local", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      files?: KbUploadFile[];
      conflictResolution?: KbConflictResolution;
    } | null;
    if (!body?.files) {
      return c.json({ code: "INVALID_STATE", error: "files array is required" }, 400);
    }
    const staged = stageLocalKbFiles(body.files);
    const result = commitStagedKb(
      ctx.workspace.rootDir,
      staged,
      ctx.workspace.getSnapshot().kbs,
      body.conflictResolution ?? "ask",
    );
    if (result.imported) ctx.workspace.reload();
    return c.json(result);
  });

  app.post("/api/workspace/kb/import/github", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      url?: string;
      conflictResolution?: KbConflictResolution;
    } | null;
    if (!body?.url) {
      return c.json({ code: "INVALID_STATE", error: "url is required" }, 400);
    }
    const staged = await stageGitHubKbUrl(body.url);
    const result = commitStagedKb(
      ctx.workspace.rootDir,
      staged,
      ctx.workspace.getSnapshot().kbs,
      body.conflictResolution ?? "ask",
    );
    if (result.imported) ctx.workspace.reload();
    return c.json(result);
  });

  app.post("/api/workspace/kb/import/commit", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      stagingId?: string;
      resolution?: Exclude<KbConflictResolution, "ask">;
    } | null;
    if (!body?.stagingId || !body.resolution) {
      return c.json({ code: "INVALID_STATE", error: "stagingId and resolution are required" }, 400);
    }
    const result = commitKbByStagingId(
      ctx.workspace.rootDir,
      body.stagingId,
      ctx.workspace.getSnapshot().kbs,
      body.resolution,
    );
    if (result.imported) ctx.workspace.reload();
    return c.json(result);
  });

  app.put("/api/workspace/kb/:id", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      name?: string;
      description?: string;
      version?: string;
      enabled?: boolean;
      body?: string;
    } | null;
    if (!body || typeof body !== "object") {
      return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
    }
    const id = c.req.param("id");
    saveKbIndex(ctx.workspace.rootDir, id, body);
    const snap = ctx.workspace.reload();
    return c.json({ item: snap.kbs.get(id) ?? null });
  });

  app.delete("/api/workspace/kb/:id", (c) => {
    deleteKbDir(ctx.workspace.rootDir, c.req.param("id"));
    ctx.workspace.reload();
    return c.json({ ok: true });
  });

  app.get("/api/workspace/kb/:id/file", (c) => {
    const relPath = c.req.query("path") ?? "INDEX.md";
    const file = readKbFile(ctx.workspace.rootDir, c.req.param("id"), relPath);
    return c.json({ file });
  });

  app.get("/api/workspace/kb/:id/raw", (c) => {
    const relPath = c.req.query("path");
    if (!relPath) return c.json({ code: "INVALID_STATE", error: "path is required" }, 400);
    const { buffer, mimeType } = readKbFileRaw(ctx.workspace.rootDir, c.req.param("id"), relPath);
    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": mimeType,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        // SECURITY: Sandbox raw KB assets so uploaded/imported SVGs cannot execute scripts in Nango's origin.
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  });

  app.put("/api/workspace/kb/:id/file", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      path?: string;
      content?: string;
      encoding?: "utf8" | "base64";
    } | null;
    if (!body?.path || typeof body.content !== "string") {
      return c.json({ code: "INVALID_STATE", error: "path and content are required" }, 400);
    }
    const id = c.req.param("id");
    const saved =
      body.encoding === "base64"
        ? writeKbAssetFile(ctx.workspace.rootDir, id, body.path, body.content)
        : writeKbTextFile(ctx.workspace.rootDir, id, body.path, body.content, {
            allowSourcesWrite: true,
            allowIndexWrite: true,
          });
    ctx.workspace.reload();
    return c.json({ ok: true, ...saved });
  });

  app.post("/api/workspace/kb/:id/file/rename", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      fromPath?: string;
      toPath?: string;
    } | null;
    if (!body?.fromPath || !body.toPath) {
      return c.json({ code: "INVALID_STATE", error: "fromPath and toPath are required" }, 400);
    }
    renameKbPath(ctx.workspace.rootDir, c.req.param("id"), body.fromPath, body.toPath);
    ctx.workspace.reload();
    return c.json({ ok: true });
  });

  app.delete("/api/workspace/kb/:id/file", (c) => {
    const relPath = c.req.query("path");
    if (!relPath) return c.json({ code: "INVALID_STATE", error: "path is required" }, 400);
    deleteKbPath(ctx.workspace.rootDir, c.req.param("id"), relPath);
    ctx.workspace.reload();
    return c.json({ ok: true });
  });

  app.post("/api/workspace/kb/:id/import", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      files?: Array<{ path: string; content: string; encoding?: "utf8" | "base64" }>;
    } | null;
    if (!body?.files || !Array.isArray(body.files)) {
      return c.json({ code: "INVALID_STATE", error: "files array is required" }, 400);
    }
    const id = c.req.param("id");
    let imported = 0;
    for (const f of body.files) {
      if (!f.path || typeof f.content !== "string") continue;
      if (f.encoding === "base64") {
        writeKbAssetFile(ctx.workspace.rootDir, id, f.path, f.content);
      } else {
        writeKbTextFile(ctx.workspace.rootDir, id, f.path, f.content, {
          allowSourcesWrite: true,
          allowIndexWrite: true,
        });
      }
      imported++;
    }
    const snap = ctx.workspace.reload();
    return c.json({ ok: true, imported, item: snap.kbs.get(id) ?? null });
  });
}
