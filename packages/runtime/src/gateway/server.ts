// Hono HTTP + WebSocket Runtime Gateway bridging NangoKernel, WorkspaceManager, Auth, and UI clients.
// See docs/01-architecture/protocol-and-gateway.md.
import type { ServerType } from "@hono/node-server";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import type { NangoKernel } from "@nango/kernel";
import {
  AuthLoginRequestSchema,
  AuthSetupRequestSchema,
  CONFIG_DEFAULTS,
  CreateCredentialRequestSchema,
  CredentialServiceTypeSchema,
  DEFAULT_USER_ID,
  NangoError,
  ProbeCredentialRequestSchema,
  UnlockCredentialsRequestSchema,
  UpdateCredentialRequestSchema,
  WsClientMessageSchema,
  createId,
  isNangoError,
  type CanonicalEvent,
  type ToolExecContext,
  type WorkspaceContext,
  type WorkspaceSnapshot,
  type WsServerMessage,
} from "@nango/shared";
import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { WSContext } from "hono/ws";
import type { AddressInfo } from "node:net";
import type { ConfigStore } from "../config/store.js";
import { sanitizeExternalOutput } from "../credentials/auth-resolver.js";
import type { CredentialVault } from "../credentials/vault.js";
import { DEFAULT_PROVIDER_BASE_URLS } from "../llm/provider.js";
import {
  commitByStagingId,
  commitStagedSkills,
  stageGitHubUrl,
  stageLocalFiles,
  stageMcpSkillFiles,
  stageNpxSkillsAdd,
  type ConflictResolution,
  type LocalUploadFile,
} from "../skills/importer.js";
import type { WorkspaceManager } from "../workspace/watcher.js";
import {
  deleteMcpServerConfig,
  deleteSkillDir,
  deleteSkillHelperPath,
  deleteToolGroupConfig,
  readSkillHelperFile,
  renameSkillHelperPath,
  saveAgentFile,
  saveMcpServerConfig,
  saveSkillFile,
  saveToolGroupConfig,
  writeSkillHelperFile,
} from "../workspace/writer.js";
import type { LocalAuthManager } from "./auth.js";

const SESSION_COOKIE = "nango_session";
const MAX_SESSION_CONTEXTS = 200;

export interface McpHubGatewayBridge {
  getServerHealth(): unknown[];
  discoverServer(serverId: string, userId?: string): Promise<unknown>;
  discoverAll?(userId?: string): Promise<unknown[]>;
  invokeDirect(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown>;
  callTool?(
    serverId: string,
    toolName: string,
    args: unknown,
    ctx: ToolExecContext,
  ): Promise<{ kind: "result"; result: unknown } | { kind: "task"; task: unknown }>;
  readResource?(serverId: string, uri: string, userId?: string): Promise<unknown>;
  getPrompt?(
    serverId: string,
    name: string,
    args?: Record<string, string>,
    userId?: string,
  ): Promise<unknown>;
  listServerTasks?(serverId: string, userId?: string): Promise<unknown[]>;
  getTask?(serverId: string, taskId: string, userId?: string): Promise<unknown>;
  updateTask?(
    serverId: string,
    taskId: string,
    inputResponses: Record<string, unknown>,
    userId?: string,
  ): Promise<unknown>;
  cancelTask?(serverId: string, taskId: string, userId?: string): Promise<unknown>;
  listSkills?(serverId: string, userId?: string): Promise<unknown>;
  readSkillFile?(
    serverId: string,
    skillUri: string,
    relPath?: string,
    userId?: string,
  ): Promise<unknown>;
  downloadSkillFiles?(
    serverId: string,
    skillUri: string,
    userId?: string,
  ): Promise<{ name: string; version: string; files: Array<{ path: string; content: Buffer }> }>;
  disconnectServer?(serverId: string): Promise<void>;
  syncServers?(): Promise<void>;
}

export interface RuntimeGatewayOptions {
  kernel: NangoKernel;
  workspace: WorkspaceManager;
  auth: LocalAuthManager;
  config?: ConfigStore;
  vault?: CredentialVault;
  mcpHub?: McpHubGatewayBridge;
  marketCatalog?: readonly unknown[];
}

interface PendingClientTool {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RuntimeGateway {
  readonly app: Hono;
  private readonly kernel: NangoKernel;
  private readonly workspace: WorkspaceManager;
  private readonly auth: LocalAuthManager;
  private readonly config?: ConfigStore;
  private readonly vault?: CredentialVault;
  private readonly mcpHub?: McpHubGatewayBridge;
  private readonly marketCatalog: readonly unknown[];
  private readonly sockets = new Set<WSContext>();
  private readonly socketUsers = new Map<WSContext, string>();
  private readonly socketSessions = new Map<WSContext, Set<string>>();
  private readonly sessionOwners = new Map<string, WSContext>();
  private readonly pendingClientTools = new Map<string, PendingClientTool>();
  private readonly sessionContexts = new Map<string, WorkspaceContext>();
  private readonly injectWebSocket: ReturnType<typeof createNodeWebSocket>["injectWebSocket"];
  private server: ServerType | null = null;
  private onKernelEvent: ((event: CanonicalEvent) => void) | null = null;
  private onWorkspaceUpdated: ((snap: WorkspaceSnapshot) => void) | null = null;

  constructor(opts: RuntimeGatewayOptions) {
    this.kernel = opts.kernel;
    this.workspace = opts.workspace;
    this.auth = opts.auth;
    this.config = opts.config;
    this.vault = opts.vault;
    this.mcpHub = opts.mcpHub;
    this.marketCatalog = opts.marketCatalog ?? [];
    this.app = new Hono();

    const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app: this.app });
    this.injectWebSocket = injectWebSocket;

    this.registerRoutes(upgradeWebSocket);
    this.bindEventBroadcasts();
  }

  getWorkspaceContext(sessionId: string): WorkspaceContext | undefined {
    return this.sessionContexts.get(sessionId);
  }

  broadcastMcpHealth(servers?: unknown[]): void {
    this.broadcast({
      type: "mcp.health",
      servers: servers ?? this.mcpHub?.getServerHealth() ?? [],
    });
  }

  // Bidirectional RPC: backend invokes a frontend tool on the socket owning this session.
  invokeClientTool(req: {
    sessionId: string;
    taskId: string;
    name: string;
    args: unknown;
    timeoutMs?: number;
  }): Promise<unknown> {
    let target = this.sessionOwners.get(req.sessionId);
    if (!target || !this.sockets.has(target)) {
      target = undefined;
      for (const ws of this.sockets) {
        if (this.socketSessions.get(ws)?.has(req.sessionId)) {
          target = ws;
          break;
        }
      }
    }
    if (!target) {
      return Promise.reject(
        new NangoError("INVALID_STATE", `No connected UI client for session '${req.sessionId}'`),
      );
    }
    const callId = createId("ctool");
    const timeoutMs = req.timeoutMs ?? 15_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingClientTools.delete(callId);
        reject(
          new NangoError("ABORTED", `Client tool '${req.name}' timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      this.pendingClientTools.set(callId, { resolve, reject, timer });
      this.send(target, {
        type: "client_tool.request",
        callId,
        sessionId: req.sessionId,
        taskId: req.taskId,
        name: req.name,
        args: req.args,
      });
    });
  }

  async start(
    port = 0,
    hostname = "127.0.0.1",
  ): Promise<{ port: number; url: string; wsUrl: string }> {
    return new Promise((resolve) => {
      this.server = serve({ fetch: this.app.fetch, port, hostname }, (info: AddressInfo) => {
        const url = `http://${hostname}:${info.port}`;
        const wsUrl = `ws://${hostname}:${info.port}/ws`;
        resolve({ port: info.port, url, wsUrl });
      });
      this.injectWebSocket(this.server);
    });
  }

  async close(): Promise<void> {
    if (this.onKernelEvent) {
      this.kernel.off("event", this.onKernelEvent);
      this.onKernelEvent = null;
    }
    if (this.onWorkspaceUpdated) {
      this.workspace.off("updated", this.onWorkspaceUpdated);
      this.onWorkspaceUpdated = null;
    }
    for (const [id, pending] of this.pendingClientTools) {
      clearTimeout(pending.timer);
      pending.reject(new NangoError("ABORTED", "Gateway closed"));
      this.pendingClientTools.delete(id);
    }
    for (const ws of this.sockets) {
      ws.close(1001, "Gateway shutting down");
    }
    this.sockets.clear();
    this.socketUsers.clear();
    this.socketSessions.clear();
    this.sessionOwners.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((res, rej) => srv.close((err) => (err ? rej(err) : res())));
    }
  }

  private extractToken(c: Context): string | undefined {
    const authHeader = c.req.header("authorization");
    if (authHeader?.startsWith("Bearer ")) {
      return authHeader.slice(7).trim();
    }
    return getCookie(c, SESSION_COOKIE) ?? c.req.query("token");
  }

  private getRequestUserId(c: Context): string {
    return this.auth.verifyTokenIdentity(this.extractToken(c))?.userId ?? DEFAULT_USER_ID;
  }

  private setAuthCookie(c: Context, token: string): void {
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: this.auth.getTokenTtlSec(),
    });
  }

  private registerRoutes(
    upgradeWebSocket: ReturnType<typeof createNodeWebSocket>["upgradeWebSocket"],
  ): void {
    this.app.onError((err, c) => {
      if (isNangoError(err)) {
        const status =
          err.code === "NOT_FOUND"
            ? 404
            : err.code === "POLICY_DENIED"
              ? 403
              : err.code === "INVALID_STATE"
                ? 400
                : 500;
        return c.json({ code: err.code, error: err.message }, status);
      }
      return c.json({ code: "INTERNAL", error: err.message }, 500);
    });

    // Public health & auth routes
    this.app.get("/api/health", (c) => c.json({ ok: true, version: "0.1.0" }));

    this.app.get("/api/auth/status", (c) => {
      const token = this.extractToken(c);
      const initialized = this.auth.isInitialized();
      const authenticated = this.auth.verifyToken(token);
      return c.json({
        initialized,
        authenticated,
        ...(authenticated ? { displayName: this.auth.getDisplayName() } : {}),
      });
    });

    this.app.post("/api/auth/setup", async (c) => {
      const body = AuthSetupRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) {
        return c.json(
          { code: "INVALID_STATE", error: body.error.issues[0]?.message ?? "Invalid request" },
          400,
        );
      }
      try {
        const token = this.auth.setup(body.data.password, body.data.displayName);
        this.setAuthCookie(c, token);
        return c.json({ ok: true, token, displayName: this.auth.getDisplayName() });
      } catch (err) {
        const code = isNangoError(err) ? err.code : "INTERNAL";
        return c.json({ code, error: err instanceof Error ? err.message : String(err) }, 409);
      }
    });

    this.app.post("/api/auth/login", async (c) => {
      const body = AuthLoginRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) {
        return c.json({ code: "INVALID_STATE", error: "Password is required" }, 400);
      }
      try {
        const token = this.auth.login(body.data.password);
        this.setAuthCookie(c, token);
        return c.json({ ok: true, token, displayName: this.auth.getDisplayName() });
      } catch (err) {
        const code = isNangoError(err) ? err.code : "POLICY_DENIED";
        return c.json({ code, error: err instanceof Error ? err.message : String(err) }, 401);
      }
    });

    this.app.post("/api/auth/logout", (c) => {
      this.auth.logout(this.extractToken(c));
      deleteCookie(c, SESSION_COOKIE, { path: "/" });
      return c.json({ ok: true });
    });

    // Auth gate for all remaining /api/* routes and /ws
    this.app.use("/api/*", async (c, next) => {
      if (!this.auth.verifyToken(this.extractToken(c))) {
        return c.json({ code: "UNAUTHORIZED", error: "Authentication required" }, 401);
      }
      await next();
    });

    this.app.get("/api/workspace", (c) => {
      const snap = this.workspace.getSnapshot();
      return c.json({
        rootDir: snap.rootDir,
        loadedAt: snap.loadedAt,
        agents: [...snap.agents.values()],
        teams: [...snap.teams.values()],
        skills: [...snap.skills.values()],
        mcpServers: [...snap.mcpServers.values()],
        toolGroups: [...snap.toolGroups.values()],
        policies: snap.policies,
        errors: snap.errors,
      });
    });

    this.app.post("/api/workspace/reload", (c) => {
      const snap = this.workspace.reload();
      this.workspace.syncSecurity(this.kernel.security, this.config?.getAuthorizedPaths());
      return c.json({ ok: true, loadedAt: snap.loadedAt, errors: snap.errors });
    });

    this.app.put("/api/workspace/agents/:id", async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== "object") {
        return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
      }
      try {
        const saved = saveAgentFile(
          this.workspace.rootDir,
          c.req.param("id"),
          body as Record<string, unknown>,
        );
        this.workspace.reload();
        this.workspace.syncSecurity(this.kernel.security, this.config?.getAuthorizedPaths());
        return c.json({ item: saved });
      } catch (err) {
        return c.json(
          { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
          400,
        );
      }
    });

    this.app.put("/api/workspace/skills/:id", async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== "object") {
        return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
      }
      try {
        const saved = saveSkillFile(
          this.workspace.rootDir,
          c.req.param("id"),
          body as Record<string, unknown>,
        );
        this.workspace.reload();
        return c.json({ item: saved });
      } catch (err) {
        return c.json(
          { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
          400,
        );
      }
    });

    this.app.delete("/api/workspace/skills/:id", (c) => {
      deleteSkillDir(this.workspace.rootDir, c.req.param("id"));
      this.workspace.reload();
      return c.json({ ok: true });
    });

    this.app.get("/api/workspace/skills/:id/file", (c) => {
      const relPath = c.req.query("path") ?? "SKILL.md";
      const file = readSkillHelperFile(this.workspace.rootDir, c.req.param("id"), relPath);
      return c.json({ file });
    });

    this.app.put("/api/workspace/skills/:id/file", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { path?: string; content?: string };
      if (!body.path || typeof body.content !== "string") {
        return c.json({ code: "INVALID_STATE", error: "path and content are required" }, 400);
      }
      writeSkillHelperFile(this.workspace.rootDir, c.req.param("id"), body.path, body.content);
      this.workspace.reload();
      return c.json({ ok: true });
    });

    this.app.post("/api/workspace/skills/:id/file/rename", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as {
        fromPath?: string;
        toPath?: string;
      };
      if (!body.fromPath || !body.toPath) {
        return c.json({ code: "INVALID_STATE", error: "fromPath and toPath are required" }, 400);
      }
      renameSkillHelperPath(this.workspace.rootDir, c.req.param("id"), body.fromPath, body.toPath);
      this.workspace.reload();
      return c.json({ ok: true });
    });

    this.app.delete("/api/workspace/skills/:id/file", (c) => {
      const relPath = c.req.query("path");
      if (!relPath) return c.json({ code: "INVALID_STATE", error: "path is required" }, 400);
      deleteSkillHelperPath(this.workspace.rootDir, c.req.param("id"), relPath);
      this.workspace.reload();
      return c.json({ ok: true });
    });

    this.app.post("/api/workspace/skills/import/local", async (c) => {
      const body = (await c.req.json().catch(() => null)) as {
        files?: LocalUploadFile[];
        conflictResolution?: ConflictResolution;
      } | null;
      if (!body?.files) {
        return c.json({ code: "INVALID_STATE", error: "files array is required" }, 400);
      }
      const staged = stageLocalFiles(body.files);
      const result = commitStagedSkills(
        this.workspace.rootDir,
        staged,
        this.workspace.getSnapshot().skills,
        body.conflictResolution ?? "ask",
      );
      if (result.imported.length > 0) this.workspace.reload();
      return c.json(result);
    });

    this.app.post("/api/workspace/skills/import/github", async (c) => {
      const body = (await c.req.json().catch(() => null)) as {
        url?: string;
        conflictResolution?: ConflictResolution;
      } | null;
      if (!body?.url) {
        return c.json({ code: "INVALID_STATE", error: "url is required" }, 400);
      }
      const staged = await stageGitHubUrl(body.url);
      const result = commitStagedSkills(
        this.workspace.rootDir,
        staged,
        this.workspace.getSnapshot().skills,
        body.conflictResolution ?? "ask",
      );
      if (result.imported.length > 0) this.workspace.reload();
      return c.json(result);
    });

    this.app.post("/api/workspace/skills/import/npx", async (c) => {
      const body = (await c.req.json().catch(() => null)) as {
        command?: string;
        conflictResolution?: ConflictResolution;
      } | null;
      if (!body?.command) {
        return c.json({ code: "INVALID_STATE", error: "command is required" }, 400);
      }
      const staged = await stageNpxSkillsAdd(body.command);
      const result = commitStagedSkills(
        this.workspace.rootDir,
        staged,
        this.workspace.getSnapshot().skills,
        body.conflictResolution ?? "ask",
      );
      if (result.imported.length > 0) this.workspace.reload();
      return c.json(result);
    });

    this.app.post("/api/workspace/skills/import/commit", async (c) => {
      const body = (await c.req.json().catch(() => null)) as {
        stagingId?: string;
        resolution?: Exclude<ConflictResolution, "ask">;
      } | null;
      if (!body?.stagingId || !body.resolution) {
        return c.json(
          { code: "INVALID_STATE", error: "stagingId and resolution are required" },
          400,
        );
      }
      const result = commitByStagingId(
        this.workspace.rootDir,
        body.stagingId,
        this.workspace.getSnapshot().skills,
        body.resolution,
      );
      if (result.imported.length > 0) this.workspace.reload();
      return c.json(result);
    });

    this.app.put("/api/workspace/mcp/:id", async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== "object") {
        return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
      }
      try {
        const saved = saveMcpServerConfig(
          this.workspace.rootDir,
          c.req.param("id"),
          body as Record<string, unknown>,
        );
        this.workspace.reload();
        return c.json({ item: saved });
      } catch (err) {
        return c.json(
          { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
          400,
        );
      }
    });

    this.app.delete("/api/workspace/mcp/:id", async (c) => {
      const id = c.req.param("id");
      deleteMcpServerConfig(this.workspace.rootDir, id);
      this.workspace.reload();
      await this.mcpHub?.disconnectServer?.(id);
      return c.json({ ok: true });
    });

    this.app.put("/api/workspace/mcp-groups/:id", async (c) => {
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== "object") {
        return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
      }
      const saved = saveToolGroupConfig(
        this.workspace.rootDir,
        c.req.param("id"),
        body as Record<string, unknown>,
      );
      this.workspace.reload();
      return c.json({ item: saved });
    });

    this.app.delete("/api/workspace/mcp-groups/:id", (c) => {
      deleteToolGroupConfig(this.workspace.rootDir, c.req.param("id"));
      this.workspace.reload();
      return c.json({ ok: true });
    });

    this.app.get("/api/board", (c) => {
      const sessionId = c.req.query("sessionId") ?? undefined;
      return c.json({
        items: this.kernel.getTaskBoard({ sessionId, userId: this.getRequestUserId(c) }),
      });
    });

    this.app.get("/api/sessions", (c) => {
      const limit = Number(c.req.query("limit") ?? 50);
      const includeInternal = c.req.query("includeInternal") === "true";
      const userId = this.getRequestUserId(c);
      return c.json({
        items: this.kernel.store.listSessions(Number.isFinite(limit) ? limit : 50, {
          ...(includeInternal ? {} : { kind: "chat" }),
          userId,
        }),
      });
    });

    this.app.get("/api/sessions/:id/events", (c) => {
      try {
        const session = this.kernel.store.assertSessionOwner(
          c.req.param("id"),
          this.getRequestUserId(c),
        );
        const events = this.kernel.store.listSessionEvents(session.id);
        return c.json({ session, events });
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

    this.app.get("/api/sessions/:id/export", (c) => {
      try {
        const session = this.kernel.store.assertSessionOwner(
          c.req.param("id"),
          this.getRequestUserId(c),
        );
        const md = this.kernel.store.exportSessionMarkdown(session.id);
        return c.text(md, 200, { "content-type": "text/markdown; charset=utf-8" });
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

    this.app.get("/api/config", (c) => {
      if (!this.config) return c.json({ error: "Config store not mounted" }, 503);
      return c.json({
        values: this.config.getAll(),
        previousValues: this.config.getPreviousValues(),
        defaults: CONFIG_DEFAULTS,
      });
    });

    this.app.patch("/api/config", async (c) => {
      if (!this.config) return c.json({ error: "Config store not mounted" }, 503);
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== "object") {
        return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
      }
      try {
        const values = this.config.patch(body as Record<string, unknown>);
        this.kernel.security.setAuthorizedPaths(this.config.getAuthorizedPaths());
        return c.json({ ok: true, values, previousValues: this.config.getPreviousValues() });
      } catch (err) {
        return c.json(
          { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
          400,
        );
      }
    });

    this.app.get("/api/credentials", (c) => {
      if (!this.vault) return c.json({ error: "Credential vault not mounted" }, 503);
      const st = c.req.query("serviceType");
      const parsed = st ? CredentialServiceTypeSchema.safeParse(st) : null;
      return c.json({
        items: this.vault.list(parsed?.success ? parsed.data : undefined, this.getRequestUserId(c)),
      });
    });

    this.app.post("/api/credentials", async (c) => {
      if (!this.vault) return c.json({ error: "Credential vault not mounted" }, 503);
      const parsed = CreateCredentialRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json(
          { code: "INVALID_STATE", error: parsed.error.issues[0]?.message ?? "Invalid credential" },
          400,
        );
      }
      const userId = this.getRequestUserId(c);
      if (parsed.data.metadata?.ownerUserId && parsed.data.metadata.ownerUserId !== userId) {
        return c.json(
          { code: "POLICY_DENIED", error: "Cannot create personal credential for another user" },
          403,
        );
      }
      try {
        return c.json({ item: this.vault.create(parsed.data) }, 201);
      } catch (err) {
        return c.json(
          { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
          409,
        );
      }
    });

    this.app.patch("/api/credentials/:id", async (c) => {
      if (!this.vault) return c.json({ error: "Credential vault not mounted" }, 503);
      const parsed = UpdateCredentialRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json(
          { code: "INVALID_STATE", error: parsed.error.issues[0]?.message ?? "Invalid update" },
          400,
        );
      }
      try {
        return c.json({
          item: this.vault.update(c.req.param("id"), parsed.data, this.getRequestUserId(c)),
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

    this.app.delete("/api/credentials/:id", (c) => {
      if (!this.vault) return c.json({ error: "Credential vault not mounted" }, 503);
      try {
        this.vault.delete(c.req.param("id"), this.getRequestUserId(c));
        return c.json({ ok: true });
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

    // SECURITY: Explicit timed unlock requires re-verifying the user's local login password.
    this.app.post("/api/credentials/unlock", async (c) => {
      if (!this.vault) return c.json({ error: "Credential vault not mounted" }, 503);
      const parsed = UnlockCredentialsRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ code: "INVALID_STATE", error: "Password is required" }, 400);
      }
      try {
        this.auth.login(parsed.data.password);
      } catch {
        return c.json({ code: "POLICY_DENIED", error: "Invalid password" }, 401);
      }
      return c.json({ secrets: this.vault.unlockAll(this.getRequestUserId(c)), ttlSec: 300 });
    });

    // Server-side LLM endpoint connectivity test & live /models discovery (secret never logged).
    this.app.post("/api/credentials/probe", async (c) => {
      const parsed = ProbeCredentialRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json(
          { ok: false, models: [], error: parsed.error.issues[0]?.message ?? "Invalid URL" },
          400,
        );
      }
      const { baseUrl, secret, provider, apiProtocol } = parsed.data;
      return c.json(await this.probeLlmModels({ baseUrl, secret, provider, apiProtocol }));
    });

    // Fetch live /models for a stored LLM credential (decrypted strictly server-side).
    this.app.get("/api/credentials/:id/models", async (c) => {
      if (!this.vault) return c.json({ ok: false, models: [], error: "Vault not mounted" }, 503);
      let resolved: ReturnType<CredentialVault["resolveSecret"]>;
      try {
        resolved = this.vault.resolveSecret(c.req.param("id"), {
          allowedServiceTypes: ["llm"],
          userId: this.getRequestUserId(c),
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
        await this.probeLlmModels({
          baseUrl,
          secret: secret || undefined,
          provider: record.provider,
          apiProtocol: record.metadata.apiProtocol,
        }),
      );
    });

    this.app.get("/api/mcp/health", (c) => {
      return c.json({ servers: this.mcpHub?.getServerHealth() ?? [] });
    });

    this.app.post("/api/mcp/servers/:id/discover", async (c) => {
      if (!this.mcpHub) return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
      const userId = this.getRequestUserId(c);
      const snapshot = await this.mcpHub.discoverServer(c.req.param("id"), userId);
      return c.json(snapshot);
    });

    this.app.post("/api/mcp/discover-all", async (c) => {
      if (!this.mcpHub?.discoverAll) {
        return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
      }
      const userId = this.getRequestUserId(c);
      const servers = await this.mcpHub.discoverAll(userId);
      return c.json({ servers });
    });

    this.app.post("/api/mcp/groups/:id/discover", async (c) => {
      if (!this.mcpHub) return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
      const groupId = c.req.param("id");
      const group = this.workspace.getSnapshot().toolGroups.get(groupId);
      if (!group) {
        throw new NangoError("NOT_FOUND", `Tool group not found: ${groupId}`);
      }
      const userId = this.getRequestUserId(c);
      const settled = await Promise.all(
        group.members.map(async (member) => {
          try {
            const snap = (await this.mcpHub!.discoverServer(member.serverId, userId)) as {
              health: { status: string; lastError?: string };
              tools: Array<Record<string, unknown> & { name: string; rawName: string }>;
            };
            const allowed = member.tools?.length ? new Set(member.tools) : null;
            const filtered = snap.tools
              .filter((t) => !allowed || allowed.has(t.rawName) || allowed.has(t.name))
              .map((t) => ({ ...t, serverId: member.serverId }));
            return {
              tools: filtered,
              error:
                snap.health.status === "error"
                  ? {
                      serverId: member.serverId,
                      error: snap.health.lastError ?? "Connection failed",
                    }
                  : null,
            };
          } catch (err) {
            return {
              tools: [],
              error: {
                serverId: member.serverId,
                error: err instanceof Error ? err.message : String(err),
              },
            };
          }
        }),
      );
      const tools = settled.flatMap((s) => s.tools);
      const errors = settled
        .map((s) => s.error)
        .filter((e): e is NonNullable<typeof e> => e !== null);
      return c.json({ group, tools, errors });
    });

    this.app.get("/api/mcp/market", (c) => {
      return c.json({ presets: this.marketCatalog });
    });

    this.app.post("/api/mcp/invoke", async (c) => {
      if (!this.mcpHub) return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
      const userId = this.getRequestUserId(c);
      const body = (await c.req.json().catch(() => ({}))) as {
        serverId?: string;
        toolName?: string;
        args?: unknown;
      };
      if (!body.toolName) {
        return c.json({ code: "INVALID_STATE", error: "toolName is required" }, 400);
      }
      const controller = new AbortController();
      const started = Date.now();
      let kind: "result" | "task" = "result";
      let result: unknown;
      let task: unknown;
      let isError = false;
      const execCtx: ToolExecContext = {
        sessionId: "inspector",
        userId,
        taskId: "inspector",
        runId: "inspector",
        agentId: "inspector",
        workingDir: null,
        unattended: false,
        signal: controller.signal,
      };
      try {
        if (body.serverId && this.mcpHub.callTool) {
          const outcome = await this.mcpHub.callTool(
            body.serverId,
            body.toolName,
            body.args ?? {},
            execCtx,
          );
          if (outcome.kind === "task") {
            kind = "task";
            task = outcome.task;
            result = outcome.task;
          } else {
            result = outcome.result;
          }
        } else {
          result = await this.mcpHub.invokeDirect(body.toolName, body.args ?? {}, execCtx);
        }
        if (result && typeof result === "object" && (result as { isError?: boolean }).isError) {
          isError = true;
        }
      } catch (err) {
        isError = true;
        result = { isError: true, message: err instanceof Error ? err.message : String(err) };
      }
      // SECURITY: Redact vault secrets before returning or persisting to SQLite, while keeping raw tags for debugging.
      if (this.vault) {
        const secrets = this.vault.getActiveSecrets();
        result = sanitizeExternalOutput(result, secrets, {
          redactSecrets: true,
          stripControlTags: false,
        });
        if (task) {
          task = sanitizeExternalOutput(task, secrets, {
            redactSecrets: true,
            stripControlTags: false,
          });
        }
      }
      const durationMs = Date.now() - started;
      const historyItem = body.serverId
        ? this.kernel.store.saveMcpToolHistory({
            userId,
            serverId: body.serverId,
            toolName: body.toolName,
            args: body.args ?? {},
            result,
            isError,
            durationMs,
          })
        : undefined;
      return c.json({ ok: !isError, kind, result, task, isError, durationMs, historyItem });
    });

    this.app.post("/api/mcp/servers/:id/resources/read", async (c) => {
      if (!this.mcpHub?.readResource) {
        return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
      }
      const body = (await c.req.json().catch(() => ({}))) as { uri?: string };
      if (!body.uri) return c.json({ code: "INVALID_STATE", error: "uri is required" }, 400);
      let result = await this.mcpHub.readResource(
        c.req.param("id"),
        body.uri,
        this.getRequestUserId(c),
      );
      if (this.vault) {
        result = sanitizeExternalOutput(result, this.vault.getActiveSecrets(), {
          redactSecrets: true,
          stripControlTags: false,
        });
      }
      return c.json({ result });
    });

    this.app.post("/api/mcp/servers/:id/prompts/get", async (c) => {
      if (!this.mcpHub?.getPrompt) {
        return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
      }
      const body = (await c.req.json().catch(() => ({}))) as {
        name?: string;
        args?: Record<string, string>;
      };
      if (!body.name) return c.json({ code: "INVALID_STATE", error: "name is required" }, 400);
      const result = await this.mcpHub.getPrompt(
        c.req.param("id"),
        body.name,
        body.args,
        this.getRequestUserId(c),
      );
      return c.json({ result });
    });

    this.app.get("/api/mcp/servers/:id/tasks", async (c) => {
      if (!this.mcpHub?.listServerTasks) {
        return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
      }
      const tasks = await this.mcpHub.listServerTasks(c.req.param("id"), this.getRequestUserId(c));
      return c.json({ tasks });
    });

    this.app.get("/api/mcp/servers/:id/tasks/:taskId", async (c) => {
      if (!this.mcpHub?.getTask) {
        return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
      }
      const task = await this.mcpHub.getTask(
        c.req.param("id"),
        c.req.param("taskId"),
        this.getRequestUserId(c),
      );
      return c.json({ task });
    });

    this.app.post("/api/mcp/servers/:id/tasks/:taskId/update", async (c) => {
      if (!this.mcpHub?.updateTask) {
        return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
      }
      const body = (await c.req.json().catch(() => ({}))) as {
        inputResponses?: Record<string, unknown>;
      };
      const task = await this.mcpHub.updateTask(
        c.req.param("id"),
        c.req.param("taskId"),
        body.inputResponses ?? {},
        this.getRequestUserId(c),
      );
      return c.json({ task });
    });

    this.app.post("/api/mcp/servers/:id/tasks/:taskId/cancel", async (c) => {
      if (!this.mcpHub?.cancelTask) {
        return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
      }
      const task = await this.mcpHub.cancelTask(
        c.req.param("id"),
        c.req.param("taskId"),
        this.getRequestUserId(c),
      );
      return c.json({ task });
    });

    this.app.get("/api/mcp/servers/:id/skills", async (c) => {
      if (!this.mcpHub?.listSkills) {
        return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
      }
      const listing = await this.mcpHub.listSkills(c.req.param("id"), this.getRequestUserId(c));
      return c.json(listing);
    });

    this.app.post("/api/mcp/servers/:id/skills/read", async (c) => {
      if (!this.mcpHub?.readSkillFile) {
        return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
      }
      const body = (await c.req.json().catch(() => ({}))) as {
        skillUri?: string;
        path?: string;
      };
      if (!body.skillUri) {
        return c.json({ code: "INVALID_STATE", error: "skillUri is required" }, 400);
      }
      const result = await this.mcpHub.readSkillFile(
        c.req.param("id"),
        body.skillUri,
        body.path,
        this.getRequestUserId(c),
      );
      return c.json(result);
    });

    this.app.post("/api/mcp/servers/:id/skills/install", async (c) => {
      if (!this.mcpHub?.downloadSkillFiles) {
        return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
      }
      const serverId = c.req.param("id");
      const body = (await c.req.json().catch(() => ({}))) as {
        skillUri?: string;
        conflictResolution?: ConflictResolution;
      };
      if (!body.skillUri) {
        return c.json({ code: "INVALID_STATE", error: "skillUri is required" }, 400);
      }
      const downloaded = await this.mcpHub.downloadSkillFiles(
        serverId,
        body.skillUri,
        this.getRequestUserId(c),
      );
      const staged = stageMcpSkillFiles(serverId, body.skillUri, downloaded.files);
      const result = commitStagedSkills(
        this.workspace.rootDir,
        staged,
        this.workspace.getSnapshot().skills,
        body.conflictResolution ?? "ask",
      );
      if (result.imported.length > 0) this.workspace.reload();
      return c.json(result);
    });

    this.app.get("/api/mcp/history", (c) => {
      const userId = this.getRequestUserId(c);
      const serverId = c.req.query("serverId");
      const toolName = c.req.query("toolName");
      if (!serverId || !toolName) {
        return c.json({ code: "INVALID_STATE", error: "serverId and toolName are required" }, 400);
      }
      return c.json({
        items: this.kernel.store.listMcpToolHistory({ userId, serverId, toolName }),
      });
    });

    this.app.patch("/api/mcp/history/:id/pin", (c) => {
      const userId = this.getRequestUserId(c);
      return c.json(this.kernel.store.toggleMcpToolHistoryPin(c.req.param("id"), userId));
    });

    this.app.patch("/api/mcp/history/:id", async (c) => {
      const userId = this.getRequestUserId(c);
      const body = (await c.req.json().catch(() => ({}))) as {
        result?: unknown;
        isError?: boolean;
        durationMs?: number;
      };
      let result = body.result;
      if (this.vault) {
        result = sanitizeExternalOutput(result, this.vault.getActiveSecrets(), {
          redactSecrets: true,
          stripControlTags: false,
        });
      }
      this.kernel.store.updateMcpToolHistoryResult(c.req.param("id"), userId, {
        result,
        isError: Boolean(body.isError),
        durationMs: Number(body.durationMs ?? 0),
      });
      return c.json({ ok: true });
    });

    this.app.delete("/api/mcp/history/:id", (c) => {
      const userId = this.getRequestUserId(c);
      this.kernel.store.deleteMcpToolHistory(c.req.param("id"), userId);
      return c.json({ ok: true });
    });

    this.app.use("/ws", async (c, next) => {
      if (!this.auth.verifyToken(this.extractToken(c))) {
        return c.json({ code: "UNAUTHORIZED", error: "Authentication required" }, 401);
      }
      await next();
    });

    this.app.get(
      "/ws",
      upgradeWebSocket((c) => {
        const userId = this.getRequestUserId(c);
        return {
          onOpen: (_evt, ws) => {
            this.sockets.add(ws);
            this.socketUsers.set(ws, userId);
            this.socketSessions.set(ws, new Set());
          },
          onMessage: (evt, ws) => {
            this.handleWsMessage(ws, typeof evt.data === "string" ? evt.data : String(evt.data));
          },
          onClose: (_evt, ws) => {
            this.sockets.delete(ws);
            this.socketUsers.delete(ws);
            this.socketSessions.delete(ws);
            for (const [sid, owner] of this.sessionOwners) {
              if (owner === ws) this.sessionOwners.delete(sid);
            }
          },
        };
      }),
    );
  }

  private async probeLlmModels(opts: {
    baseUrl: string;
    secret?: string;
    provider?: string;
    apiProtocol?: string;
  }): Promise<{ ok: boolean; models: string[]; error?: string }> {
    const endpoint = `${opts.baseUrl.replace(/\/+$/, "")}/models`;
    const isAnthropic =
      opts.apiProtocol === "anthropic" ||
      (!opts.apiProtocol && opts.provider?.toLowerCase() === "anthropic");
    try {
      const res = await fetch(endpoint, {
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

  private bindSessionToSocket(ws: WSContext, sessionId: string, exclusive = false): void {
    if (exclusive) {
      this.socketSessions.set(ws, new Set([sessionId]));
    } else {
      let set = this.socketSessions.get(ws);
      if (!set) {
        set = new Set();
        this.socketSessions.set(ws, set);
      }
      set.add(sessionId);
    }
    this.sessionOwners.set(sessionId, ws);
  }

  private setSessionContext(sessionId: string, ctx: WorkspaceContext): void {
    this.sessionContexts.delete(sessionId);
    if (this.sessionContexts.size >= MAX_SESSION_CONTEXTS) {
      const oldest = this.sessionContexts.keys().next().value;
      if (oldest) this.sessionContexts.delete(oldest);
    }
    this.sessionContexts.set(sessionId, ctx);
  }

  private bindEventBroadcasts(): void {
    this.onKernelEvent = (event: CanonicalEvent) => {
      // SECURITY: Fail closed — never broadcast an event whose owning userId cannot be resolved.
      const ownerUserId = event.userId ?? this.kernel.store.getSession(event.sessionId)?.userId;
      if (!ownerUserId) return;
      const raw = JSON.stringify({ type: "event", event } satisfies WsServerMessage);
      let matched = false;
      for (const ws of this.sockets) {
        if (this.socketUsers.get(ws) !== ownerUserId) continue;
        if (this.socketSessions.get(ws)?.has(event.sessionId)) {
          ws.send(raw);
          matched = true;
        }
      }
      if (!matched) {
        for (const ws of this.sockets) {
          if (this.socketUsers.get(ws) !== ownerUserId) continue;
          if ((this.socketSessions.get(ws)?.size ?? 0) === 0) {
            ws.send(raw);
          }
        }
      }
    };
    this.kernel.on("event", this.onKernelEvent);

    this.onWorkspaceUpdated = (snap: WorkspaceSnapshot) => {
      this.config?.reload();
      this.workspace.syncSecurity(this.kernel.security, this.config?.getAuthorizedPaths());
      void this.mcpHub?.syncServers?.();
      this.broadcast({
        type: "workspace.updated",
        loadedAt: snap.loadedAt,
        counts: {
          agents: snap.agents.size,
          teams: snap.teams.size,
          skills: snap.skills.size,
          mcpServers: snap.mcpServers.size,
        },
      });
    };
    this.workspace.on("updated", this.onWorkspaceUpdated);
  }

  private send(ws: WSContext, msg: WsServerMessage): void {
    ws.send(JSON.stringify(msg));
  }

  private broadcast(msg: WsServerMessage): void {
    const raw = JSON.stringify(msg);
    for (const ws of this.sockets) {
      ws.send(raw);
    }
  }

  private handleWsMessage(ws: WSContext, raw: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      this.send(ws, { type: "error", code: "INVALID_JSON", message: "Malformed JSON frame" });
      return;
    }

    const parsed = WsClientMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.send(ws, {
        type: "error",
        code: "INVALID_MESSAGE",
        message: parsed.error.issues[0]?.message ?? "Invalid WS message",
      });
      return;
    }

    const msg = parsed.data;
    if (msg.type === "ping") {
      this.send(ws, { type: "pong" });
      return;
    }

    if (msg.type === "client_tool.result") {
      const pending = this.pendingClientTools.get(msg.callId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingClientTools.delete(msg.callId);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new NangoError("INTERNAL", msg.error ?? "Client tool failed"));
      }
      return;
    }

    const ackOk = (data?: unknown) => {
      if (msg.requestId)
        this.send(ws, { type: "rpc.ack", requestId: msg.requestId, ok: true, data });
    };

    const userId = this.socketUsers.get(ws) ?? DEFAULT_USER_ID;
    try {
      if (msg.type === "session.create") {
        const session = this.kernel.createSession({
          userId,
          activeAgentId: msg.activeAgentId,
          workingDir: msg.workingDir,
        });
        this.bindSessionToSocket(ws, session.id);
        ackOk({ session });
      } else if (msg.type === "session.subscribe") {
        this.kernel.store.assertSessionOwner(msg.sessionId, userId);
        this.bindSessionToSocket(ws, msg.sessionId, true);
        ackOk({ sessionId: msg.sessionId });
      } else if (msg.type === "run.start") {
        this.kernel.store.assertSessionOwner(msg.sessionId, userId);
        this.bindSessionToSocket(ws, msg.sessionId);
        if (msg.workspaceContext) {
          this.setSessionContext(msg.sessionId, msg.workspaceContext);
        }
        const task = this.kernel.submitTask({
          sessionId: msg.sessionId,
          userId,
          title: msg.title ?? msg.goal.slice(0, 60),
          goal: msg.goal,
          strategy: msg.strategy ?? "react",
          workingDir: msg.workingDir,
        });
        ackOk({ task });
      } else if (msg.type === "steering.send") {
        const item = this.kernel.enqueueSteering(msg.sessionId, msg.text, userId);
        this.bindSessionToSocket(ws, msg.sessionId);
        ackOk({ item });
      } else if (msg.type === "followup.send") {
        const item = this.kernel.enqueueFollowUp(msg.sessionId, msg.text, userId);
        this.bindSessionToSocket(ws, msg.sessionId);
        ackOk({ item });
      } else if (msg.type === "interaction.resolve") {
        const interaction = this.kernel.resolveInteraction(msg.interactionId, msg.decision, userId);
        ackOk({ interaction });
      } else if (msg.type === "task.cancel") {
        this.kernel.cancelTask(msg.taskId, userId);
        ackOk({ taskId: msg.taskId });
      } else if (msg.type === "task.retry") {
        const task = this.kernel.retryTask(msg.taskId, userId);
        ackOk({ task });
      } else if (msg.type === "board.get") {
        ackOk({ items: this.kernel.getTaskBoard({ sessionId: msg.sessionId, userId }) });
      }
    } catch (err) {
      const code = isNangoError(err) ? err.code : "INTERNAL";
      const error = err instanceof Error ? err.message : String(err);
      if (msg.requestId) {
        this.send(ws, { type: "rpc.ack", requestId: msg.requestId, ok: false, code, error });
      } else {
        this.send(ws, { type: "error", code, message: error });
      }
    }
  }
}
