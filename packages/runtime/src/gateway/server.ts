// Hono HTTP + WebSocket Runtime Gateway bridging NangoKernel, WorkspaceManager, Auth, and UI clients.
import type { ServerType } from "@hono/node-server";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import type { OpenSandboxAdapter, PyodideRuntimeManager } from "@nango/domain-sandbox";
import type { SshConnectionPool } from "@nango/domain-ssh";
import { validateWorkingDir, type NangoKernel } from "@nango/kernel";
import {
  AuthLoginRequestSchema,
  AuthSetupRequestSchema,
  ChangePasswordRequestSchema,
  CreateUserRequestSchema,
  NangoError,
  ResetPasswordRequestSchema,
  UpdateUserRequestSchema,
  WsClientMessageSchema,
  createId,
  isNangoError,
  type CanonicalEvent,
  type OutboxRecord,
  type ToolExecContext,
  type WorkspaceContext,
  type WorkspaceSnapshot,
  type WsServerMessage,
} from "@nango/shared";
import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { WSContext } from "hono/ws";
import type { AddressInfo } from "node:net";
import { ZodError } from "zod";
import type { ConfigStore } from "../config/store.js";
import { sanitizeExternalOutput } from "../credentials/auth-resolver.js";
import type { CredentialVault } from "../credentials/vault.js";
import type { MemoryStore } from "../memory/store.js";
import { resolveSubmissionTarget, type ExternalAgentRef } from "../harness/target-resolver.js";
import { ToolInvoker } from "../tools/invoker.js";
import type { WorkspaceManager } from "../workspace/watcher.js";
import type { AuthIdentity, LocalAuthManager } from "./auth.js";
import { registerCredentialRoutes } from "./routes/credentials.js";
import { registerDataSourceRoutes } from "./routes/datasources.js";
import { registerKbRoutes } from "./routes/kb.js";
import { registerMcpRoutes } from "./routes/mcp.js";
import { registerScheduleRoutes } from "./routes/schedules.js";
import { registerSshRoutes } from "./routes/ssh.js";
import { registerWorkspaceRoutes } from "./routes/workspace.js";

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

export interface ExternalAgentsGatewayBridge {
  getAgents(): unknown[];
  getHealth(): unknown[];
  discoverAll(opts?: { userId?: string }): Promise<{ agents: unknown[]; health: unknown[] }>;
  discoverEndpoint(
    endpointId: string,
    opts?: { userId?: string },
  ): Promise<{ agents: unknown[]; health: unknown }>;
}

export interface ScheduleTriggerGatewayBridge {
  triggerNow(scheduleId: string, userId?: string): unknown;
}

export interface GatewayRouteContext {
  kernel: NangoKernel;
  workspace: WorkspaceManager;
  auth: LocalAuthManager;
  invoker: ToolInvoker;
  config?: ConfigStore;
  vault?: CredentialVault;
  mcpHub?: McpHubGatewayBridge;
  externalHub?: ExternalAgentsGatewayBridge;
  scheduleTrigger?: ScheduleTriggerGatewayBridge;
  memory?: MemoryStore;
  marketCatalog: readonly unknown[];
  getRequestUserId(c: Context): string;
  getRequestIdentity(c: Context): AuthIdentity | null;
  redactExternal(value: unknown): unknown;
}

export interface RuntimeGatewayOptions {
  kernel: NangoKernel;
  workspace: WorkspaceManager;
  auth: LocalAuthManager;
  invoker?: ToolInvoker;
  config?: ConfigStore;
  vault?: CredentialVault;
  mcpHub?: McpHubGatewayBridge;
  externalHub?: ExternalAgentsGatewayBridge;
  scheduleTrigger?: ScheduleTriggerGatewayBridge;
  memory?: MemoryStore;
  sshPool?: SshConnectionPool;
  sandboxRuntime?: PyodideRuntimeManager;
  openSandbox?: OpenSandboxAdapter;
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
  private readonly invoker: ToolInvoker;
  private readonly config?: ConfigStore;
  private readonly vault?: CredentialVault;
  private readonly mcpHub?: McpHubGatewayBridge;
  private readonly externalHub?: ExternalAgentsGatewayBridge;
  private readonly scheduleTrigger?: ScheduleTriggerGatewayBridge;
  private readonly memory?: MemoryStore;
  private readonly sshPool?: SshConnectionPool;
  private readonly sandboxRuntime?: PyodideRuntimeManager;
  private readonly openSandbox?: OpenSandboxAdapter;
  private readonly marketCatalog: readonly unknown[];
  private readonly sockets = new Set<WSContext>();
  private readonly socketUsers = new Map<WSContext, string>();
  private readonly socketSessions = new Map<WSContext, Set<string>>();
  private readonly sessionOwners = new Map<string, WSContext>();
  private readonly pendingClientTools = new Map<string, PendingClientTool>();
  private readonly wsIdentities = new WeakMap<Request, AuthIdentity>();
  private readonly sessionContexts = new Map<string, WorkspaceContext>();
  private readonly injectWebSocket: ReturnType<typeof createNodeWebSocket>["injectWebSocket"];
  private server: ServerType | null = null;
  private onKernelEvent: ((event: CanonicalEvent) => void) | null = null;
  private onFollowUpReady:
    | ((payload: {
        sessionId: string;
        userId: string;
        agentId: string;
        inboxId: string;
        text: string;
      }) => void)
    | null = null;
  private onWorkspaceUpdated: ((snap: WorkspaceSnapshot) => void) | null = null;

  constructor(opts: RuntimeGatewayOptions) {
    this.kernel = opts.kernel;
    this.workspace = opts.workspace;
    this.auth = opts.auth;
    this.config = opts.config;
    this.vault = opts.vault;
    this.mcpHub = opts.mcpHub;
    this.invoker =
      opts.invoker ??
      new ToolInvoker({
        security: opts.kernel.security,
        blobs: opts.kernel.blobs,
        sanitizeOutput: (_name, out, { origin }) =>
          origin === "inspector"
            ? this.redactExternal(out)
            : sanitizeExternalOutput(out, this.vault?.getActiveSecrets() ?? []),
      });
    this.externalHub = opts.externalHub;
    this.scheduleTrigger = opts.scheduleTrigger;
    this.memory = opts.memory;
    this.sshPool = opts.sshPool;
    this.sandboxRuntime = opts.sandboxRuntime;
    this.openSandbox = opts.openSandbox;
    this.marketCatalog = opts.marketCatalog ?? [];
    this.app = new Hono();

    const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app: this.app });
    this.injectWebSocket = injectWebSocket;

    this.registerRoutes(upgradeWebSocket);
    this.bindEventBroadcasts();
    this.kernel.registerDeliveryChannel({
      id: "desktop",
      send: async (record) => {
        this.pushNotification(record);
      },
    });
  }

  pushNotification(notification: OutboxRecord): void {
    const task = this.kernel.store.getTask(notification.taskId);
    const ownerUserId = task ? this.kernel.store.getSession(task.sessionId)?.userId : undefined;
    if (!ownerUserId) return;
    const raw = JSON.stringify({ type: "notification", notification } satisfies WsServerMessage);
    for (const ws of this.sockets) {
      if (this.socketUsers.get(ws) === ownerUserId) {
        ws.send(raw);
      }
    }
  }

  getWorkspaceContext(sessionId: string): WorkspaceContext | undefined {
    return this.sessionContexts.get(sessionId);
  }

  private resolveValidatedWorkingDir(raw: string | null | undefined): string | null | undefined {
    if (raw === undefined || raw === null || raw === "") return raw === "" ? null : raw;
    const check = validateWorkingDir(raw, this.kernel.security.getBlockedPaths());
    if (!check.ok) {
      throw new NangoError("INVALID_STATE", check.reason);
    }
    return check.resolvedPath;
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
    if (this.onFollowUpReady) {
      this.kernel.off("followup.ready", this.onFollowUpReady);
      this.onFollowUpReady = null;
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
    return getCookie(c, SESSION_COOKIE);
  }

  private getRequestIdentity(c: Context): AuthIdentity | null {
    return this.auth.verifyTokenIdentity(this.extractToken(c));
  }

  private getRequestUserId(c: Context): string {
    const identity = this.getRequestIdentity(c);
    if (!identity) throw new NangoError("POLICY_DENIED", "Authentication required");
    return identity.userId;
  }

  private setAuthCookie(c: Context, token: string): void {
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: this.auth.getTokenTtlSec(),
    });
  }

  private redactExternal(value: unknown): unknown {
    if (!this.vault) return value;
    return sanitizeExternalOutput(value, this.vault.getActiveSecrets(), {
      redactSecrets: true,
      stripControlTags: false,
    });
  }

  private registerRoutes(
    upgradeWebSocket: ReturnType<typeof createNodeWebSocket>["upgradeWebSocket"],
  ): void {
    this.app.onError((err, c) => {
      if (err instanceof ZodError) {
        return c.json(
          { code: "INVALID_STATE", error: err.issues[0]?.message ?? "Invalid request" },
          400,
        );
      }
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
      const initialized = this.auth.isInitialized();
      const identity = this.getRequestIdentity(c);
      return c.json({
        initialized,
        authenticated: identity !== null,
        ...(identity
          ? {
              userId: identity.userId,
              email: identity.email,
              displayName: identity.displayName,
              role: identity.role,
              mustChangePassword: identity.mustChangePassword,
            }
          : {}),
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
        const { token, user } = this.auth.setup(body.data);
        this.setAuthCookie(c, token);
        return c.json({ ok: true, token, user, displayName: user.displayName });
      } catch (err) {
        const code = isNangoError(err) ? err.code : "INTERNAL";
        return c.json({ code, error: err instanceof Error ? err.message : String(err) }, 409);
      }
    });

    this.app.post("/api/auth/login", async (c) => {
      const body = AuthLoginRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) {
        return c.json(
          {
            code: "INVALID_STATE",
            error: body.error.issues[0]?.message ?? "Email and password are required",
          },
          400,
        );
      }
      try {
        const { token, user } = this.auth.login(body.data.email, body.data.password);
        this.setAuthCookie(c, token);
        return c.json({
          ok: true,
          token,
          user,
          displayName: user.displayName,
          mustChangePassword: user.mustChangePassword,
        });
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

    // Allowed while mustChangePassword is true (requires valid current session token).
    this.app.post("/api/auth/change-password", async (c) => {
      const identity = this.getRequestIdentity(c);
      if (!identity) {
        return c.json({ code: "UNAUTHORIZED", error: "Authentication required" }, 401);
      }
      const body = ChangePasswordRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) {
        return c.json(
          { code: "INVALID_STATE", error: body.error.issues[0]?.message ?? "Invalid request" },
          400,
        );
      }
      try {
        const { token, user } = this.auth.changePassword(
          identity.userId,
          body.data.currentPassword,
          body.data.newPassword,
        );
        this.setAuthCookie(c, token);
        return c.json({ ok: true, token, user });
      } catch (err) {
        const status = isNangoError(err) && err.code === "POLICY_DENIED" ? 401 : 400;
        return c.json(
          {
            code: isNangoError(err) ? err.code : "INVALID_STATE",
            error: err instanceof Error ? err.message : String(err),
          },
          status,
        );
      }
    });

    // Auth & mandatory password-change gate for all remaining /api/* routes
    this.app.use("/api/*", async (c, next) => {
      const identity = this.getRequestIdentity(c);
      if (!identity) {
        return c.json({ code: "UNAUTHORIZED", error: "Authentication required" }, 401);
      }
      if (identity.mustChangePassword) {
        return c.json(
          {
            code: "PASSWORD_CHANGE_REQUIRED",
            error: "You must change your temporary password before continuing",
          },
          403,
        );
      }
      await next();
    });

    // Short-lived single-use WS ticket endpoint (G-2)
    this.app.post("/api/auth/ws-ticket", (c) => {
      const identity = this.getRequestIdentity(c)!;
      return c.json(this.auth.issueWsTicket(identity.userId));
    });

    // Admin-only team user management
    const requireAdmin = (c: Context): AuthIdentity | null => {
      const identity = this.getRequestIdentity(c);
      return identity?.role === "admin" ? identity : null;
    };

    this.app.get("/api/auth/users", (c) => {
      if (!requireAdmin(c)) {
        return c.json({ code: "POLICY_DENIED", error: "Admin access required" }, 403);
      }
      return c.json({ items: this.auth.listUsers() });
    });

    this.app.post("/api/auth/users", async (c) => {
      if (!requireAdmin(c)) {
        return c.json({ code: "POLICY_DENIED", error: "Admin access required" }, 403);
      }
      const body = CreateUserRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) {
        return c.json(
          { code: "INVALID_STATE", error: body.error.issues[0]?.message ?? "Invalid user" },
          400,
        );
      }
      try {
        return c.json({ item: this.auth.createUser(body.data) }, 201);
      } catch (err) {
        return c.json(
          { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
          409,
        );
      }
    });

    this.app.patch("/api/auth/users/:userId", async (c) => {
      if (!requireAdmin(c)) {
        return c.json({ code: "POLICY_DENIED", error: "Admin access required" }, 403);
      }
      const body = UpdateUserRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) {
        return c.json(
          { code: "INVALID_STATE", error: body.error.issues[0]?.message ?? "Invalid update" },
          400,
        );
      }
      try {
        return c.json({ item: this.auth.updateUser(c.req.param("userId"), body.data) });
      } catch (err) {
        const status = isNangoError(err) && err.code === "NOT_FOUND" ? 404 : 400;
        return c.json(
          {
            code: isNangoError(err) ? err.code : "INVALID_STATE",
            error: err instanceof Error ? err.message : String(err),
          },
          status,
        );
      }
    });

    this.app.post("/api/auth/users/:userId/reset-password", async (c) => {
      if (!requireAdmin(c)) {
        return c.json({ code: "POLICY_DENIED", error: "Admin access required" }, 403);
      }
      const body = ResetPasswordRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) {
        return c.json(
          { code: "INVALID_STATE", error: body.error.issues[0]?.message ?? "Invalid password" },
          400,
        );
      }
      try {
        return c.json({
          item: this.auth.resetPassword(c.req.param("userId"), body.data.tempPassword),
        });
      } catch (err) {
        const status = isNangoError(err) && err.code === "NOT_FOUND" ? 404 : 400;
        return c.json(
          {
            code: isNangoError(err) ? err.code : "INVALID_STATE",
            error: err instanceof Error ? err.message : String(err),
          },
          status,
        );
      }
    });

    this.app.delete("/api/auth/users/:userId", (c) => {
      const admin = requireAdmin(c);
      if (!admin) {
        return c.json({ code: "POLICY_DENIED", error: "Admin access required" }, 403);
      }
      try {
        this.auth.deleteUser(c.req.param("userId"), admin.userId);
        return c.json({ ok: true });
      } catch (err) {
        const status = isNangoError(err) && err.code === "NOT_FOUND" ? 404 : 400;
        return c.json(
          {
            code: isNangoError(err) ? err.code : "INVALID_STATE",
            error: err instanceof Error ? err.message : String(err),
          },
          status,
        );
      }
    });

    const routeCtx: GatewayRouteContext = {
      kernel: this.kernel,
      workspace: this.workspace,
      auth: this.auth,
      invoker: this.invoker,
      config: this.config,
      vault: this.vault,
      mcpHub: this.mcpHub,
      externalHub: this.externalHub,
      scheduleTrigger: this.scheduleTrigger,
      memory: this.memory,
      marketCatalog: this.marketCatalog,
      getRequestUserId: (c) => this.getRequestUserId(c),
      getRequestIdentity: (c) => this.getRequestIdentity(c),
      redactExternal: (v) => this.redactExternal(v),
    };
    registerWorkspaceRoutes(this.app, routeCtx);
    registerKbRoutes(this.app, routeCtx);
    registerScheduleRoutes(this.app, routeCtx);
    registerSshRoutes(this.app, routeCtx, this.sshPool);
    registerDataSourceRoutes(this.app, routeCtx);
    registerCredentialRoutes(this.app, routeCtx);
    registerMcpRoutes(this.app, routeCtx);

    this.app.get("/api/notifications", (c) => {
      const userId = this.getRequestUserId(c);
      const unreadOnly = c.req.query("unreadOnly") === "true";
      const rawLimit = Number(c.req.query("limit"));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50;
      return c.json({
        items: this.kernel.store.listNotificationsForUser(userId, { unreadOnly, limit }),
      });
    });

    this.app.post("/api/notifications/:id/read", (c) => {
      const userId = this.getRequestUserId(c);
      const updated = this.kernel.store.markOutboxRead(c.req.param("id"), userId);
      if (!updated) return c.json({ code: "NOT_FOUND", error: "Notification not found" }, 404);
      return c.json({ item: updated });
    });

    this.app.post("/api/notifications/read-all", (c) => {
      const userId = this.getRequestUserId(c);
      const updated = this.kernel.store.markAllOutboxRead(userId);
      return c.json({ ok: true, updated });
    });

    this.app.get("/api/sandbox/status", (c) => {
      const mode = this.config?.get("sandbox.mode") ?? "wasm";
      if (mode === "opensandbox" && this.openSandbox) {
        return c.json(this.openSandbox.getStatus());
      }
      if (!this.sandboxRuntime) {
        return c.json({ mode: "wasm", ready: false, cachedPackages: [] });
      }
      return c.json(this.sandboxRuntime.getStatus());
    });

    this.app.post("/api/sandbox/prepare", async (c) => {
      if (!this.sandboxRuntime) {
        return c.json({ code: "INVALID_STATE", error: "Sandbox runtime unavailable" }, 503);
      }
      await this.sandboxRuntime.ensureCoreReady();
      return c.json(this.sandboxRuntime.getStatus());
    });

    // SECURITY (G-2): Never accept long-lived bearer tokens in WS query strings; allow Bearer header,
    // same-origin HttpOnly session cookie, or short-lived single-use ?ticket= from /api/auth/ws-ticket.
    this.app.use("/ws", async (c, next) => {
      const ticket = c.req.query("ticket");
      const identity = ticket ? this.auth.consumeWsTicket(ticket) : this.getRequestIdentity(c);
      if (!identity) {
        return c.json({ code: "UNAUTHORIZED", error: "Authentication required" }, 401);
      }
      if (identity.mustChangePassword) {
        return c.json(
          {
            code: "PASSWORD_CHANGE_REQUIRED",
            error: "You must change your temporary password before continuing",
          },
          403,
        );
      }
      this.wsIdentities.set(c.req.raw, identity);
      await next();
    });

    this.app.get(
      "/ws",
      upgradeWebSocket((c) => {
        const userId = this.wsIdentities.get(c.req.raw)?.userId;
        if (!userId) throw new NangoError("POLICY_DENIED", "Authentication required");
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

    this.onFollowUpReady = (payload) => {
      try {
        const resolved = resolveSubmissionTarget({
          workspace: this.workspace.getSnapshot(),
          externalAgents: (this.externalHub?.getAgents() ?? []) as ExternalAgentRef[],
          targetId: payload.agentId,
        });
        this.kernel.submitTask({
          sessionId: payload.sessionId,
          userId: payload.userId,
          agentId: resolved.agentId,
          executorKind: resolved.executorKind,
          title: payload.text.slice(0, 60),
          goal: payload.text,
          strategy: resolved.strategy,
          approvalMode: resolved.approvalMode,
          approvalModeSource: resolved.approvalModeSource,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const owner = this.sessionOwners.get(payload.sessionId);
        if (owner) {
          this.send(owner, { type: "error", code: "INVALID_STATE", message });
        }
      }
    };
    this.kernel.on("followup.ready", this.onFollowUpReady);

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

    const userId = this.socketUsers.get(ws);
    if (!userId) {
      ws.close(1008, "Authentication required");
      return;
    }
    try {
      if (msg.type === "session.create") {
        const workingDir = this.resolveValidatedWorkingDir(msg.workingDir);
        const session = this.kernel.createSession({
          userId,
          activeAgentId: msg.activeAgentId,
          workingDir,
        });
        this.bindSessionToSocket(ws, session.id);
        ackOk({ session });
      } else if (msg.type === "session.subscribe") {
        const session = this.kernel.store.assertSessionOwner(msg.sessionId, userId);
        this.bindSessionToSocket(ws, msg.sessionId, true);
        const board = this.kernel.getTaskBoard({ sessionId: msg.sessionId, userId });
        const pendingInteractions = board.flatMap((b) => b.pendingInteractions);
        const events = msg.afterEventId
          ? this.kernel.store.listSessionEventsForReplay(msg.sessionId, msg.afterEventId)
          : undefined;
        const lastEventId =
          events && events.length > 0
            ? events[events.length - 1]!.id
            : this.kernel.store.getLastSessionEventId(msg.sessionId);
        ackOk({
          sessionId: msg.sessionId,
          session,
          board,
          pendingInteractions,
          lastEventId,
          ...(events ? { events } : {}),
        });
      } else if (msg.type === "run.start") {
        const attachments = msg.attachments ?? [];
        if (!msg.goal.trim() && attachments.length === 0) {
          throw new NangoError("INVALID_STATE", "Message text or attachment is required.");
        }
        const session = this.kernel.store.assertSessionOwner(msg.sessionId, userId);
        this.bindSessionToSocket(ws, msg.sessionId);
        if (msg.workspaceContext) {
          this.setSessionContext(msg.sessionId, msg.workspaceContext);
        }
        const validatedWorkingDir = this.resolveValidatedWorkingDir(msg.workingDir);
        const fallbackTitle = attachments[0]?.name ?? "Image attachment";
        if (!session.title) {
          const autoTitle = (msg.title ?? (msg.goal.trim() || fallbackTitle)).trim().slice(0, 80);
          if (autoTitle) this.kernel.store.updateSession(msg.sessionId, { title: autoTitle });
        }
        if (validatedWorkingDir !== undefined && validatedWorkingDir !== session.workingDir) {
          this.kernel.store.updateSession(msg.sessionId, { workingDir: validatedWorkingDir });
        }
        const resolvedTarget = resolveSubmissionTarget({
          workspace: this.workspace.getSnapshot(),
          externalAgents: (this.externalHub?.getAgents() ?? []) as ExternalAgentRef[],
          targetId: session.activeAgentId,
          requestedStrategy: msg.strategy,
        });
        const effectiveApprovalMode = msg.approvalMode ?? resolvedTarget.approvalMode;
        const effectiveApprovalSource = msg.approvalMode
          ? ("chat_override" as const)
          : resolvedTarget.approvalModeSource;
        const task = this.kernel.submitTask({
          sessionId: msg.sessionId,
          userId,
          agentId: resolvedTarget.agentId,
          executorKind: resolvedTarget.executorKind,
          title: msg.title ?? (msg.goal.trim() || fallbackTitle).slice(0, 60),
          goal: msg.goal,
          input: attachments.length > 0 ? { attachments } : undefined,
          strategy: resolvedTarget.strategy,
          workingDir: validatedWorkingDir,
          approvalMode: effectiveApprovalMode,
          approvalModeSource: effectiveApprovalSource,
          clientRequestId: msg.clientRequestId ?? null,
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
