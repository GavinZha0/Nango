import { NangoError, isNangoError } from "@nango/shared";
import type { Hono } from "hono";
import {
  commitByStagingId,
  commitStagedSkills,
  stageGitHubUrl,
  stageLocalFiles,
  stageNpxSkillsAdd,
  type ConflictResolution,
  type LocalUploadFile,
} from "../../skills/importer.js";
import {
  deleteAgentFile,
  deleteExternalEndpointConfig,
  deleteMcpServerConfig,
  deleteSkillDir,
  deleteSkillHelperPath,
  deleteToolGroupConfig,
  readSkillHelperFile,
  renameSkillHelperPath,
  saveAgentFile,
  saveExternalEndpointConfig,
  saveMcpServerConfig,
  saveSkillFile,
  saveToolGroupConfig,
  writeSkillHelperFile,
} from "../../workspace/writer.js";
import type { GatewayRouteContext } from "../server.js";

export function registerWorkspaceRoutes(app: Hono, ctx: GatewayRouteContext): void {
  app.get("/api/workspace", (c) => {
    const snap = ctx.workspace.getSnapshot();
    const userId = ctx.getRequestUserId(c);
    const llmCredRefs = new Set(
      (ctx.vault?.list("llm", userId) ?? []).flatMap((cr) => [cr.id, cr.name]),
    );
    const agents = [...snap.agents.values()].map((a) => ({
      ...a,
      usable: Boolean(
        a.credentialId?.trim() &&
        a.model?.trim() &&
        (!ctx.vault || llmCredRefs.has(a.credentialId.trim())),
      ),
    }));
    return c.json({
      rootDir: snap.rootDir,
      loadedAt: snap.loadedAt,
      agents,
      teams: [...snap.teams.values()],
      skills: [...snap.skills.values()],
      kbs: [...snap.kbs.values()],
      mcpServers: [...snap.mcpServers.values()],
      toolGroups: [...snap.toolGroups.values()],
      externalEndpoints: [...snap.externalEndpoints.values()],
      schedules: [...snap.schedules.values()],
      sshHosts: [...snap.sshHosts.values()],
      dataSources: [...snap.dataSources.values()],
      policies: snap.policies,
      errors: snap.errors,
    });
  });

  app.post("/api/workspace/reload", (c) => {
    const snap = ctx.workspace.reload();
    ctx.workspace.syncSecurity(ctx.kernel.security, ctx.config?.getAuthorizedPaths());
    return c.json({ ok: true, loadedAt: snap.loadedAt, errors: snap.errors });
  });

  app.get("/api/agents/:id/prompt-preview", async (c) => {
    const agentId = c.req.param("id");
    const userId = ctx.getRequestUserId(c);
    const timezone = c.req.query("timezone") || undefined;
    const phase = c.req.query("phase") || undefined;
    if (!ctx.previewAgentPrompt) {
      return c.json({ code: "INVALID_STATE", error: "Prompt preview is not configured" }, 503);
    }
    const preview = await ctx.previewAgentPrompt(agentId, userId, timezone, phase);
    if (!preview) {
      return c.json({ code: "NOT_FOUND", error: `Agent not found: '${agentId}'` }, 404);
    }
    return c.json(preview);
  });

  app.put("/api/workspace/agents/:id", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
    }
    const raw = body as Record<string, unknown>;
    if (!String(raw.credentialId ?? "").trim() || !String(raw.model ?? "").trim()) {
      return c.json(
        { code: "INVALID_STATE", error: "LLM credential and model are required for an agent." },
        400,
      );
    }
    try {
      const saved = saveAgentFile(ctx.workspace.rootDir, c.req.param("id"), raw);
      ctx.workspace.reload();
      ctx.workspace.syncSecurity(ctx.kernel.security, ctx.config?.getAuthorizedPaths());
      return c.json({ item: saved });
    } catch (err) {
      return c.json(
        { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.delete("/api/workspace/agents/:id", (c) => {
    try {
      deleteAgentFile(ctx.workspace.rootDir, c.req.param("id"));
      ctx.workspace.reload();
      ctx.workspace.syncSecurity(ctx.kernel.security, ctx.config?.getAuthorizedPaths());
      return c.json({ ok: true });
    } catch (err) {
      return c.json(
        { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.put("/api/workspace/external-endpoints/:id", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
    }
    try {
      const saved = saveExternalEndpointConfig(
        ctx.workspace.rootDir,
        c.req.param("id"),
        body as Record<string, unknown>,
      );
      ctx.workspace.reload();
      return c.json({ item: saved });
    } catch (err) {
      return c.json(
        { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.delete("/api/workspace/external-endpoints/:id", (c) => {
    try {
      deleteExternalEndpointConfig(ctx.workspace.rootDir, c.req.param("id"));
      ctx.workspace.reload();
      return c.json({ ok: true });
    } catch (err) {
      return c.json(
        { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.get("/api/external-agents", (c) => {
    return c.json({
      agents: ctx.externalHub?.getAgents() ?? [],
      health: ctx.externalHub?.getHealth() ?? [],
    });
  });

  app.post("/api/external-agents/discover", async (c) => {
    if (!ctx.externalHub) {
      return c.json({ agents: [], health: [] });
    }
    const body = (await c.req.json().catch(() => ({}))) as { endpointId?: string };
    const userId = ctx.getRequestUserId(c);
    if (body.endpointId) {
      await ctx.externalHub.discoverEndpoint(body.endpointId, { userId });
    } else {
      await ctx.externalHub.discoverAll({ userId });
    }
    return c.json({
      agents: ctx.externalHub.getAgents(),
      health: ctx.externalHub.getHealth(),
    });
  });

  app.put("/api/workspace/skills/:id", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
    }
    try {
      const saved = saveSkillFile(
        ctx.workspace.rootDir,
        c.req.param("id"),
        body as Record<string, unknown>,
      );
      ctx.workspace.reload();
      return c.json({ item: saved });
    } catch (err) {
      return c.json(
        { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.delete("/api/workspace/skills/:id", (c) => {
    deleteSkillDir(ctx.workspace.rootDir, c.req.param("id"));
    ctx.workspace.reload();
    return c.json({ ok: true });
  });

  app.get("/api/workspace/skills/:id/file", (c) => {
    const relPath = c.req.query("path") ?? "SKILL.md";
    const file = readSkillHelperFile(ctx.workspace.rootDir, c.req.param("id"), relPath);
    return c.json({ file });
  });

  app.put("/api/workspace/skills/:id/file", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { path?: string; content?: string };
    if (!body.path || typeof body.content !== "string") {
      return c.json({ code: "INVALID_STATE", error: "path and content are required" }, 400);
    }
    writeSkillHelperFile(ctx.workspace.rootDir, c.req.param("id"), body.path, body.content);
    ctx.workspace.reload();
    return c.json({ ok: true });
  });

  app.post("/api/workspace/skills/:id/file/rename", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      fromPath?: string;
      toPath?: string;
    };
    if (!body.fromPath || !body.toPath) {
      return c.json({ code: "INVALID_STATE", error: "fromPath and toPath are required" }, 400);
    }
    renameSkillHelperPath(ctx.workspace.rootDir, c.req.param("id"), body.fromPath, body.toPath);
    ctx.workspace.reload();
    return c.json({ ok: true });
  });

  app.delete("/api/workspace/skills/:id/file", (c) => {
    const relPath = c.req.query("path");
    if (!relPath) return c.json({ code: "INVALID_STATE", error: "path is required" }, 400);
    deleteSkillHelperPath(ctx.workspace.rootDir, c.req.param("id"), relPath);
    ctx.workspace.reload();
    return c.json({ ok: true });
  });

  app.post("/api/workspace/skills/import/local", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      files?: LocalUploadFile[];
      conflictResolution?: ConflictResolution;
    } | null;
    if (!body?.files) {
      return c.json({ code: "INVALID_STATE", error: "files array is required" }, 400);
    }
    const staged = stageLocalFiles(body.files);
    const result = commitStagedSkills(
      ctx.workspace.rootDir,
      staged,
      ctx.workspace.getSnapshot().skills,
      body.conflictResolution ?? "ask",
    );
    if (result.imported.length > 0) ctx.workspace.reload();
    return c.json(result);
  });

  app.post("/api/workspace/skills/import/github", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      url?: string;
      conflictResolution?: ConflictResolution;
    } | null;
    if (!body?.url) {
      return c.json({ code: "INVALID_STATE", error: "url is required" }, 400);
    }
    const staged = await stageGitHubUrl(body.url);
    const result = commitStagedSkills(
      ctx.workspace.rootDir,
      staged,
      ctx.workspace.getSnapshot().skills,
      body.conflictResolution ?? "ask",
    );
    if (result.imported.length > 0) ctx.workspace.reload();
    return c.json(result);
  });

  app.post("/api/workspace/skills/import/npx", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      command?: string;
      conflictResolution?: ConflictResolution;
    } | null;
    if (!body?.command) {
      return c.json({ code: "INVALID_STATE", error: "command is required" }, 400);
    }
    const staged = await stageNpxSkillsAdd(body.command);
    const result = commitStagedSkills(
      ctx.workspace.rootDir,
      staged,
      ctx.workspace.getSnapshot().skills,
      body.conflictResolution ?? "ask",
    );
    if (result.imported.length > 0) ctx.workspace.reload();
    return c.json(result);
  });

  app.post("/api/workspace/skills/import/commit", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      stagingId?: string;
      resolution?: Exclude<ConflictResolution, "ask">;
    } | null;
    if (!body?.stagingId || !body.resolution) {
      return c.json({ code: "INVALID_STATE", error: "stagingId and resolution are required" }, 400);
    }
    const result = commitByStagingId(
      ctx.workspace.rootDir,
      body.stagingId,
      ctx.workspace.getSnapshot().skills,
      body.resolution,
    );
    if (result.imported.length > 0) ctx.workspace.reload();
    return c.json(result);
  });

  app.put("/api/workspace/mcp/:id", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
    }
    const id = c.req.param("id");
    const raw = body as Record<string, unknown>;
    const existing = ctx.workspace.getSnapshot().mcpServers.get(id);
    const prevTrust = Boolean(existing?.trustInstructions);
    const nextTrust = Boolean(raw.trustInstructions);
    // SECURITY: Only admins may enable or change trustInstructions on MCP servers.
    if (nextTrust !== prevTrust && ctx.getRequestIdentity(c)?.role !== "admin") {
      return c.json(
        { code: "POLICY_DENIED", error: "Admin role required to change trustInstructions" },
        403,
      );
    }
    try {
      const saved = saveMcpServerConfig(ctx.workspace.rootDir, id, raw);
      ctx.workspace.reload();
      return c.json({ item: saved });
    } catch (err) {
      return c.json(
        { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  });

  app.delete("/api/workspace/mcp/:id", async (c) => {
    const id = c.req.param("id");
    deleteMcpServerConfig(ctx.workspace.rootDir, id);
    ctx.workspace.reload();
    await ctx.mcpHub?.disconnectServer?.(id);
    return c.json({ ok: true });
  });

  app.put("/api/workspace/mcp-groups/:id", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
    }
    const saved = saveToolGroupConfig(
      ctx.workspace.rootDir,
      c.req.param("id"),
      body as Record<string, unknown>,
    );
    ctx.workspace.reload();
    return c.json({ item: saved });
  });

  app.delete("/api/workspace/mcp-groups/:id", (c) => {
    deleteToolGroupConfig(ctx.workspace.rootDir, c.req.param("id"));
    ctx.workspace.reload();
    return c.json({ ok: true });
  });

  app.get("/api/board", (c) => {
    const sessionId = c.req.query("sessionId") ?? undefined;
    return c.json({
      items: ctx.kernel.getTaskBoard({ sessionId, userId: ctx.getRequestUserId(c) }),
    });
  });

  app.get("/api/sessions", (c) => {
    const limit = Number(c.req.query("limit") ?? 50);
    const includeInternal = c.req.query("includeInternal") === "true";
    const agentId = c.req.query("agentId")?.trim() || undefined;
    const userId = ctx.getRequestUserId(c);
    return c.json({
      items: ctx.kernel.store.listSessions(Number.isFinite(limit) ? limit : 50, {
        ...(includeInternal ? {} : { kind: "chat" }),
        ...(agentId ? { agentId } : {}),
        userId,
      }),
    });
  });

  app.get("/api/sessions/:id/events", (c) => {
    try {
      const userId = ctx.getRequestUserId(c);
      const session = ctx.kernel.store.assertSessionOwner(c.req.param("id"), userId);
      const afterEventId = c.req.query("afterEventId")?.trim() || null;
      const events = ctx.kernel.store.history.listSessionEventsForReplay(session.id, afterEventId);
      const lastEventId =
        events[events.length - 1]?.id ?? ctx.kernel.store.history.getLastSessionEventId(session.id);
      const boardItems = ctx.kernel.getTaskBoard({ sessionId: session.id, userId });
      const activeTask =
        boardItems.find(
          (b) =>
            b.task.status === "running" ||
            b.task.status === "queued" ||
            b.task.status === "sleeping",
        )?.task ?? null;
      const pendingInteractions = boardItems.flatMap((b) => b.pendingInteractions);
      return c.json({
        session,
        events,
        lastEventId,
        activeTaskId: activeTask?.id ?? null,
        pendingInteractions,
      });
    } catch (err) {
      const status = isNangoError(err)
        ? err.code === "NOT_FOUND"
          ? 404
          : err.code === "POLICY_DENIED"
            ? 403
            : 500
        : 500;
      return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
    }
  });

  app.get("/api/sessions/:id/export", (c) => {
    try {
      const session = ctx.kernel.store.assertSessionOwner(
        c.req.param("id"),
        ctx.getRequestUserId(c),
      );
      const md = ctx.kernel.store.history.exportSessionMarkdown(session.id);
      return c.text(String(ctx.redactExternal(md)), 200, {
        "content-type": "text/markdown; charset=utf-8",
      });
    } catch (err) {
      const status = isNangoError(err)
        ? err.code === "NOT_FOUND"
          ? 404
          : err.code === "POLICY_DENIED"
            ? 403
            : 500
        : 500;
      return c.json({ error: err instanceof Error ? err.message : String(err) }, status);
    }
  });

  app.patch("/api/sessions/:id", async (c) => {
    const session = ctx.kernel.store.assertSessionOwner(c.req.param("id"), ctx.getRequestUserId(c));
    const body = (await c.req.json().catch(() => null)) as {
      title?: string | null;
      pinned?: boolean;
      activeAgentId?: string;
    } | null;
    if (!body || typeof body !== "object") {
      return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
    }
    const patch: { title?: string | null; pinned?: boolean; activeAgentId?: string } = {};
    if (body.title !== undefined) {
      patch.title = body.title === null ? null : String(body.title).trim().slice(0, 120) || null;
    }
    if (typeof body.pinned === "boolean") {
      patch.pinned = body.pinned;
    }
    if (typeof body.activeAgentId === "string" && body.activeAgentId.trim()) {
      patch.activeAgentId = body.activeAgentId.trim();
    }
    ctx.kernel.store.updateSession(session.id, patch);
    return c.json({ session: ctx.kernel.store.getSessionOrThrow(session.id) });
  });

  app.delete("/api/sessions/:id", (c) => {
    const session = ctx.kernel.store.assertSessionOwner(c.req.param("id"), ctx.getRequestUserId(c));
    ctx.kernel.store.deleteSession(session.id);
    return c.json({ ok: true });
  });

  const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
  const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
  const BLOB_PATH_RE = /^\d{4}-\d{2}\/[a-f0-9]{64}$/;

  app.post("/api/blobs", async (c) => {
    const body = await c.req.parseBody();
    const file = body.file;
    if (!(file instanceof File)) {
      throw new NangoError("INVALID_STATE", "Multipart field 'file' is required");
    }
    const mimeType = (file.type || "").toLowerCase();
    if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
      throw new NangoError(
        "INVALID_STATE",
        `Unsupported image type '${mimeType || "unknown"}'. Allowed: png, jpeg, webp, gif.`,
      );
    }
    if (file.size === 0 || file.size > MAX_IMAGE_UPLOAD_BYTES) {
      throw new NangoError("INVALID_STATE", "Image must be between 1 B and 10 MB");
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { blobRef } = ctx.kernel.store.blobs.maybeExternalize(bytes, mimeType);
    if (!blobRef) {
      throw new NangoError("INTERNAL", "Failed to store image blob");
    }
    return c.json(
      {
        attachment: {
          name: (file.name || "image").slice(0, 255),
          mimeType,
          sizeBytes: bytes.byteLength,
          blobPath: blobRef.path.replace(/\\/g, "/"),
        },
      },
      201,
    );
  });

  app.get("/api/blobs/raw", (c) => {
    const relPath = (c.req.query("path") ?? "").replace(/\\/g, "/");
    // SECURITY: Strict content-addressed path format prevents directory traversal.
    if (!BLOB_PATH_RE.test(relPath)) {
      throw new NangoError("INVALID_STATE", "Invalid blob path");
    }
    const reqMime = (c.req.query("mime") ?? "application/octet-stream").toLowerCase();
    const mimeType = ALLOWED_IMAGE_MIMES.has(reqMime) ? reqMime : "application/octet-stream";
    let bytes: Buffer;
    try {
      bytes = ctx.kernel.store.blobs.readBytes({
        blobId: "",
        path: relPath,
        sha256: "",
        sizeBytes: 0,
        preview: "",
        contentType: mimeType,
      });
    } catch {
      throw new NangoError("NOT_FOUND", "Blob not found");
    }
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": mimeType,
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  });

  app.get("/api/memory", (c) => {
    if (!ctx.memory) {
      throw new NangoError("INVALID_STATE", "Memory store is not configured.");
    }
    const userId = ctx.getRequestUserId(c);
    return c.json({
      user: ctx.memory.read("user", { userId }),
      shared: ctx.memory.read("memory", { userId }),
    });
  });

  app.put("/api/memory", async (c) => {
    if (!ctx.memory) {
      throw new NangoError("INVALID_STATE", "Memory store is not configured.");
    }
    const userId = ctx.getRequestUserId(c);
    const body = (await c.req.json()) as { target?: unknown; content?: unknown };
    const target = body.target === "user" ? "user" : body.target === "memory" ? "memory" : null;
    if (!target || typeof body.content !== "string") {
      throw new NangoError(
        "INVALID_STATE",
        "Expected { target: 'user'|'memory', content: string }",
      );
    }
    const saved = ctx.memory.saveRaw(target, body.content, { userId });
    return c.json({ ok: true, item: saved });
  });

  app.get("/api/blobs", (c) => {
    const relPath = (c.req.query("path") ?? "").replace(/\\/g, "/");
    // SECURITY: Strict content-addressed path format prevents directory traversal.
    if (!BLOB_PATH_RE.test(relPath)) {
      throw new NangoError("INVALID_STATE", "Invalid blob path");
    }
    const content = ctx.kernel.store.blobs.readText({
      blobId: "",
      path: relPath,
      sha256: "",
      sizeBytes: 0,
      preview: "",
      contentType: "text/plain",
    });
    return c.json({ content: ctx.redactExternal(content) });
  });
}
