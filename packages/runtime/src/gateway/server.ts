// Hono HTTP + WebSocket Runtime Gateway bridging NangoKernel, WorkspaceManager, Auth, and UI clients.
import type { ServerType } from "@hono/node-server";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import type { LocalCodeflowStore } from "@nango/domain-codeflow";
import type { ParquetSlotCache } from "@nango/domain-datasource";
import type { ExternalAgentHub } from "@nango/domain-executors";
import type { McpHubToolProvider } from "@nango/domain-mcp-hub";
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
  createId,
  isNangoError,
  type CanonicalEvent,
  type CodeflowRunResult,
  type OutboxRecord,
  type WorkspaceContext,
  type WorkspaceSnapshot,
  type WsServerMessage,
} from "@nango/shared";
import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { WSContext } from "hono/ws";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { ZodError } from "zod";
import type { ConfigStore } from "../config/store.js";
import { applySensitiveRules } from "../guardrails/privacy.js";
import {
  createOutputRedactor,
  sanitizeExternalOutput,
  type OutputRedactor,
} from "../guardrails/sanitize.js";
import type { CredentialVault } from "../credentials/vault.js";
import type { MemoryStore } from "../memory/store.js";
import type { LocalArtifactStore } from "../artifacts/store.js";
import { resolveSubmissionTarget, type ExternalAgentRef } from "../harness/target-resolver.js";
import { ToolInvoker } from "../tools/invoker.js";
import type { ScheduleTrigger } from "../triggers/schedule-trigger.js";
import type { WorkspaceManager } from "../workspace/watcher.js";
import type { AuthIdentity, LocalAuthManager } from "./auth.js";
import { AuthRateLimiter } from "./rate-limit.js";
import { registerArtifactRoutes, registerPublicArtifactShareRoutes } from "./routes/artifacts.js";
import { registerCodeflowRoutes } from "./routes/codeflows.js";
import { registerCredentialRoutes } from "./routes/credentials.js";
import { registerDataSourceRoutes } from "./routes/datasources.js";
import { registerKbRoutes } from "./routes/kb.js";
import { registerMcpRoutes } from "./routes/mcp.js";
import { registerScheduleRoutes } from "./routes/schedules.js";
import { registerSecurityRoutes } from "./routes/security.js";
import { registerSshRoutes } from "./routes/ssh.js";
import { registerWorkspaceRoutes } from "./routes/workspace.js";
import { SandboxOriginServer } from "./sandbox-origin.js";
import { handleGatewayWsMessage } from "./ws-handler.js";

const SESSION_COOKIE = "nango_session";
const MAX_SESSION_CONTEXTS = 200;

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || host === "127.0.0.1" || host.startsWith("127.");
}

function detectLanIpv4(): string | null {
  const nets = networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const net of entries ?? []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return null;
}

export interface GatewayRouteContext {
  kernel: NangoKernel;
  workspace: WorkspaceManager;
  auth: LocalAuthManager;
  invoker: ToolInvoker;
  config?: ConfigStore;
  vault?: CredentialVault;
  mcpHub?: McpHubToolProvider;
  externalHub?: ExternalAgentHub;
  scheduleTrigger?: ScheduleTrigger;
  memory?: MemoryStore;
  artifacts?: LocalArtifactStore;
  codeflows?: LocalCodeflowStore;
  runCodeflowDirect?: (opts: {
    userId: string;
    code: string;
    title?: string;
    inputs?: Record<string, unknown>;
    signal?: AbortSignal;
  }) => Promise<CodeflowRunResult>;
  parquetCache?: ParquetSlotCache;
  marketCatalog: readonly unknown[];
  previewAgentPrompt?: (
    agentId: string,
    userId: string,
    timezone?: string | null,
    phase?: string,
  ) => Promise<unknown | null>;
  getRequestUserId(c: Context): string;
  getRequestIdentity(c: Context): AuthIdentity | null;
  getClientMeta(c: Context): { ipAddress: string | null; userAgent: string | null };
  recordAuditLog(entry: Parameters<NangoKernel["store"]["recordAuditLog"]>[0]): void;
  authRateLimiter: AuthRateLimiter;
  getSandboxOrigin(): string | null;
  isLanSharingEnabled(): boolean;
  buildShareUrl(c: Context, path: string): string;
  redactExternal(value: unknown): unknown;
}

export interface RuntimeGatewayOptions {
  kernel: NangoKernel;
  workspace: WorkspaceManager;
  auth: LocalAuthManager;
  invoker?: ToolInvoker;
  config?: ConfigStore;
  vault?: CredentialVault;
  mcpHub?: McpHubToolProvider;
  externalHub?: ExternalAgentHub;
  scheduleTrigger?: ScheduleTrigger;
  memory?: MemoryStore;
  artifacts?: LocalArtifactStore;
  codeflows?: LocalCodeflowStore;
  runCodeflowDirect?: GatewayRouteContext["runCodeflowDirect"];
  sshPool?: SshConnectionPool;
  parquetCache?: ParquetSlotCache;
  sandboxRuntime?: PyodideRuntimeManager;
  openSandbox?: OpenSandboxAdapter;
  marketCatalog?: readonly unknown[];
  authRateLimiter?: AuthRateLimiter;
  previewAgentPrompt?: (
    agentId: string,
    userId: string,
    timezone?: string | null,
    phase?: string,
  ) => Promise<unknown | null>;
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
  private readonly mcpHub?: McpHubToolProvider;
  private readonly externalHub?: ExternalAgentHub;
  private readonly scheduleTrigger?: ScheduleTrigger;
  private readonly memory?: MemoryStore;
  private readonly artifacts?: LocalArtifactStore;
  private readonly codeflows?: LocalCodeflowStore;
  private readonly runCodeflowDirect?: GatewayRouteContext["runCodeflowDirect"];
  private readonly sshPool?: SshConnectionPool;
  private readonly sandboxOrigin = new SandboxOriginServer();
  private readonly parquetCache?: ParquetSlotCache;
  private readonly sandboxRuntime?: PyodideRuntimeManager;
  private readonly openSandbox?: OpenSandboxAdapter;
  private readonly marketCatalog: readonly unknown[];
  private readonly authRateLimiter: AuthRateLimiter;
  private readonly previewAgentPrompt?: RuntimeGatewayOptions["previewAgentPrompt"];
  private readonly sockets = new Set<WSContext>();
  private readonly socketUsers = new Map<WSContext, string>();
  private readonly socketSessions = new Map<WSContext, Set<string>>();
  private readonly sessionOwners = new Map<string, WSContext>();
  private readonly pendingClientTools = new Map<string, PendingClientTool>();
  private readonly wsIdentities = new WeakMap<Request, AuthIdentity>();
  private readonly sessionContexts = new Map<string, WorkspaceContext>();
  private readonly injectWebSocket: ReturnType<typeof createNodeWebSocket>["injectWebSocket"];
  private server: ServerType | null = null;
  private boundHostname = "127.0.0.1";
  private boundPort = 0;
  private onKernelEvent: ((event: CanonicalEvent) => void) | null = null;
  private onFollowUpReady:
    | ((payload: {
        sessionId: string;
        userId: string;
        agentId: string;
        inboxId: string;
        text: string;
        consume: () => void;
      }) => void)
    | null = null;
  private readonly outputRedactor: OutputRedactor;
  private onWorkspaceUpdated: ((snap: WorkspaceSnapshot) => void) | null = null;

  constructor(opts: RuntimeGatewayOptions) {
    this.kernel = opts.kernel;
    this.workspace = opts.workspace;
    this.auth = opts.auth;
    this.config = opts.config;
    this.vault = opts.vault;
    this.outputRedactor = createOutputRedactor({
      getActiveSecrets: this.vault ? () => this.vault!.getActiveSecrets() : undefined,
      getSensitiveConfig: () => this.workspace.getSnapshot().policies.guardrails.sensitive,
    });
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
    this.artifacts = opts.artifacts;
    this.codeflows = opts.codeflows;
    this.runCodeflowDirect = opts.runCodeflowDirect;
    this.sshPool = opts.sshPool;
    this.parquetCache = opts.parquetCache;
    this.sandboxRuntime = opts.sandboxRuntime;
    this.openSandbox = opts.openSandbox;
    this.marketCatalog = opts.marketCatalog ?? [];
    this.authRateLimiter = opts.authRateLimiter ?? new AuthRateLimiter();
    this.previewAgentPrompt = opts.previewAgentPrompt;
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
    this.boundHostname = hostname;
    const info = await new Promise<{ port: number; url: string; wsUrl: string }>((resolve) => {
      this.server = serve({ fetch: this.app.fetch, port, hostname }, (addr: AddressInfo) => {
        this.boundPort = addr.port;
        const url = `http://${hostname}:${addr.port}`;
        const wsUrl = `ws://${hostname}:${addr.port}/ws`;
        resolve({ port: addr.port, url, wsUrl });
      });
      this.injectWebSocket(this.server);
    });
    const desiredSandboxPort = port > 0 ? info.port + 1 : 0;
    try {
      await this.sandboxOrigin.start(desiredSandboxPort, hostname);
    } catch {
      await this.sandboxOrigin.start(0, hostname).catch(() => {});
    }
    return info;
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
    await this.sandboxOrigin.close();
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

  private isLanSharingEnabled(): boolean {
    return !isLoopbackHost(this.boundHostname);
  }

  private buildShareUrl(c: Context, path: string): string {
    const originHeader = c.req.header("origin");
    if (originHeader) {
      try {
        const parsed = new URL(originHeader);
        if (!isLoopbackHost(parsed.hostname)) return `${parsed.origin}${path}`;
      } catch {
        // Ignore malformed Origin header.
      }
    }
    const reqHost = c.req.header("x-forwarded-host") ?? c.req.header("host");
    if (reqHost) {
      const hostOnly = reqHost.replace(/:\d+$/, "");
      if (!isLoopbackHost(hostOnly)) {
        const proto = c.req.header("x-forwarded-proto") ?? "http";
        return `${proto}://${reqHost}${path}`;
      }
    }
    const isWildcard = this.boundHostname === "0.0.0.0" || this.boundHostname === "::";
    const host = isWildcard ? (detectLanIpv4() ?? this.boundHostname) : this.boundHostname;
    const portSuffix = this.boundPort > 0 && this.boundPort !== 80 ? `:${this.boundPort}` : "";
    return `http://${host}${portSuffix}${path}`;
  }

  private redactExternal(value: unknown): unknown {
    return this.outputRedactor.redactValue(value, { scope: "output" });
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

    const getClientMeta = (c: Context): { ipAddress: string | null; userAgent: string | null } => {
      // SECURITY: Ignore spoofable X-Forwarded-For / X-Real-IP headers unless behind a trusted proxy.
      const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)
        ?.incoming;
      const ipAddress = incoming?.socket?.remoteAddress || null;
      const userAgent = c.req.header("user-agent")?.slice(0, 300) ?? null;
      return { ipAddress, userAgent };
    };

    const safeRecordAuditLog = (
      entry: Parameters<typeof this.kernel.store.recordAuditLog>[0],
    ): void => {
      try {
        this.kernel.store.recordAuditLog(entry);
      } catch (err) {
        console.warn("[gateway] Failed to record audit log:", err);
      }
    };

    this.app.post("/api/auth/setup", async (c) => {
      const data = AuthSetupRequestSchema.parse(await c.req.json().catch(() => null));
      let result: ReturnType<LocalAuthManager["setup"]>;
      try {
        result = this.auth.setup(data);
      } catch (err) {
        const code = isNangoError(err) ? err.code : "INTERNAL";
        return c.json({ code, error: err instanceof Error ? err.message : String(err) }, 409);
      }
      const { token, user } = result;
      this.setAuthCookie(c, token);
      const { ipAddress, userAgent } = getClientMeta(c);
      safeRecordAuditLog({
        category: "auth",
        action: "setup",
        actorUserId: user.userId,
        actorEmail: user.email,
        actorName: user.displayName,
        outcome: "success",
        ipAddress,
        userAgent,
      });
      return c.json({ ok: true, token, user, displayName: user.displayName });
    });

    this.app.post("/api/auth/login", async (c) => {
      const data = AuthLoginRequestSchema.parse(await c.req.json().catch(() => null));
      const { ipAddress, userAgent } = getClientMeta(c);
      const email = data.email.trim().toLowerCase();
      const ipKey = `login:ip:${ipAddress ?? "unknown"}`;
      const accountKey = `login:acct:${email}:${ipAddress ?? "unknown"}`;
      const rateKeys = [accountKey, ipKey];

      const limit = this.authRateLimiter.check(rateKeys);
      if (!limit.allowed) {
        safeRecordAuditLog({
          category: "auth",
          action: "login_locked",
          actorEmail: email,
          outcome: "failure",
          ipAddress,
          userAgent,
          detail: `Rate limited (${limit.retryAfterSec}s)`,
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

      let result: ReturnType<LocalAuthManager["login"]>;
      try {
        result = this.auth.login(data.email, data.password);
      } catch (err) {
        this.authRateLimiter.recordFailure(rateKeys);
        const message = err instanceof Error ? err.message : String(err);
        safeRecordAuditLog({
          category: "auth",
          action: "login_failed",
          actorEmail: email,
          outcome: "failure",
          ipAddress,
          userAgent,
          detail: message,
        });
        const code = isNangoError(err) ? err.code : "POLICY_DENIED";
        return c.json({ code, error: message }, 401);
      }
      this.authRateLimiter.reset([accountKey]);
      const { token, user } = result;
      this.setAuthCookie(c, token);
      safeRecordAuditLog({
        category: "auth",
        action: "login",
        actorUserId: user.userId,
        actorEmail: user.email,
        actorName: user.displayName,
        outcome: "success",
        ipAddress,
        userAgent,
      });
      return c.json({
        ok: true,
        token,
        user,
        displayName: user.displayName,
        mustChangePassword: user.mustChangePassword,
      });
    });

    this.app.post("/api/auth/logout", (c) => {
      const identity = this.getRequestIdentity(c);
      this.auth.logout(this.extractToken(c));
      deleteCookie(c, SESSION_COOKIE, { path: "/" });
      if (identity) {
        const { ipAddress, userAgent } = getClientMeta(c);
        safeRecordAuditLog({
          category: "auth",
          action: "logout",
          actorUserId: identity.userId,
          actorEmail: identity.email,
          actorName: identity.displayName,
          outcome: "success",
          ipAddress,
          userAgent,
        });
      }
      return c.json({ ok: true });
    });

    // Allowed while mustChangePassword is true (requires valid current session token).
    this.app.post("/api/auth/change-password", async (c) => {
      const identity = this.getRequestIdentity(c);
      if (!identity) {
        return c.json({ code: "UNAUTHORIZED", error: "Authentication required" }, 401);
      }
      const data = ChangePasswordRequestSchema.parse(await c.req.json().catch(() => null));
      let result: ReturnType<LocalAuthManager["changePassword"]>;
      try {
        result = this.auth.changePassword(identity.userId, data.currentPassword, data.newPassword);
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
      const { token, user } = result;
      this.setAuthCookie(c, token);
      const { ipAddress, userAgent } = getClientMeta(c);
      safeRecordAuditLog({
        category: "auth",
        action: "password_change",
        actorUserId: user.userId,
        actorEmail: user.email,
        actorName: user.displayName,
        outcome: "success",
        ipAddress,
        userAgent,
      });
      return c.json({ ok: true, token, user });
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
      artifacts: this.artifacts,
      codeflows: this.codeflows,
      runCodeflowDirect: this.runCodeflowDirect,
      parquetCache: this.parquetCache,
      marketCatalog: this.marketCatalog,
      previewAgentPrompt: this.previewAgentPrompt,
      getRequestUserId: (c) => this.getRequestUserId(c),
      getRequestIdentity: (c) => this.getRequestIdentity(c),
      getClientMeta,
      recordAuditLog: safeRecordAuditLog,
      authRateLimiter: this.authRateLimiter,
      getSandboxOrigin: () => this.sandboxOrigin.origin,
      isLanSharingEnabled: () => this.isLanSharingEnabled(),
      buildShareUrl: (c, path) => this.buildShareUrl(c, path),
      redactExternal: (v) => this.redactExternal(v),
    };

    registerPublicArtifactShareRoutes(this.app, routeCtx);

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

    // Short-lived single-use WS ticket endpoint
    this.app.post("/api/auth/ws-ticket", (c) => {
      const identity = this.getRequestIdentity(c)!;
      return c.json(this.auth.issueWsTicket(identity.userId));
    });

    // Admin-only team user management
    const requireAdmin = (c: Context): AuthIdentity => {
      const identity = this.getRequestIdentity(c);
      if (identity?.role !== "admin") {
        throw new NangoError("POLICY_DENIED", "Admin access required");
      }
      return identity;
    };

    this.app.get("/api/audit", (c) => {
      requireAdmin(c);
      const rawCat = c.req.query("category");
      const category = rawCat === "auth" || rawCat === "resource" ? rawCat : undefined;
      const action = c.req.query("action")?.trim() || undefined;
      const limit = Number(c.req.query("limit") ?? 50);
      const offset = Number(c.req.query("offset") ?? 0);
      return c.json(
        this.kernel.store.listAuditLogs({
          category,
          action,
          limit: Number.isFinite(limit) ? limit : 50,
          offset: Number.isFinite(offset) ? offset : 0,
        }),
      );
    });

    this.app.get("/api/auth/users", (c) => {
      requireAdmin(c);
      return c.json({ items: this.auth.listUsers() });
    });

    this.app.post("/api/auth/users", async (c) => {
      requireAdmin(c);
      const data = CreateUserRequestSchema.parse(await c.req.json().catch(() => null));
      try {
        return c.json({ item: this.auth.createUser(data) }, 201);
      } catch (err) {
        return c.json(
          { code: "INVALID_STATE", error: err instanceof Error ? err.message : String(err) },
          409,
        );
      }
    });

    this.app.patch("/api/auth/users/:userId", async (c) => {
      const admin = requireAdmin(c);
      const data = UpdateUserRequestSchema.parse(await c.req.json().catch(() => null));
      return c.json({ item: this.auth.updateUser(c.req.param("userId"), data, admin.userId) });
    });

    this.app.post("/api/auth/users/:userId/reset-password", async (c) => {
      const admin = requireAdmin(c);
      const body = (await c.req.json().catch(() => ({}))) ?? {};
      const data = ResetPasswordRequestSchema.parse(body);
      const result = this.auth.resetPassword(
        c.req.param("userId"),
        data.tempPassword,
        admin.userId,
      );
      return c.json({ item: result.user, tempPassword: result.tempPassword });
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

    registerWorkspaceRoutes(this.app, routeCtx);
    registerArtifactRoutes(this.app, routeCtx);
    registerCodeflowRoutes(this.app, routeCtx);
    registerKbRoutes(this.app, routeCtx);
    registerScheduleRoutes(this.app, routeCtx);
    registerSshRoutes(this.app, routeCtx, this.sshPool);
    registerDataSourceRoutes(this.app, routeCtx);
    registerCredentialRoutes(this.app, routeCtx);
    registerSecurityRoutes(this.app, routeCtx);
    registerMcpRoutes(this.app, routeCtx);

    this.app.get("/api/notifications", (c) => {
      const userId = this.getRequestUserId(c);
      const unreadOnly = c.req.query("unreadOnly") === "true";
      const rawLimit = Number(c.req.query("limit"));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50;
      return c.json({
        items: this.kernel.store.notifications.listNotificationsForUser(userId, {
          unreadOnly,
          limit,
        }),
      });
    });

    this.app.post("/api/notifications/:id/read", (c) => {
      const userId = this.getRequestUserId(c);
      const updated = this.kernel.store.notifications.markOutboxRead(c.req.param("id"), userId);
      if (!updated) return c.json({ code: "NOT_FOUND", error: "Notification not found" }, 404);
      return c.json({ item: updated });
    });

    this.app.post("/api/notifications/read-all", (c) => {
      const userId = this.getRequestUserId(c);
      const updated = this.kernel.store.notifications.markAllOutboxRead(userId);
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

    // SECURITY: Never accept long-lived bearer tokens in WS query strings; allow Bearer header,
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
        const latestSession = this.kernel.store.getSession(payload.sessionId);
        const targetAgentId = latestSession?.activeAgentId ?? payload.agentId;
        const resolved = resolveSubmissionTarget({
          workspace: this.workspace.getSnapshot(),
          externalAgents: (this.externalHub?.getAgents() ?? []) as ExternalAgentRef[],
          targetId: targetAgentId,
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
          clientRequestId: `followup:${payload.inboxId}`,
        });
        // Consume follow-up only after submission succeeds so a resolver error never drops it.
        payload.consume();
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
    handleGatewayWsMessage(
      {
        kernel: this.kernel,
        workspace: this.workspace,
        getExternalAgents: () => (this.externalHub?.getAgents() ?? []) as ExternalAgentRef[],
        getSocketUser: (s) => this.socketUsers.get(s),
        bindSessionToSocket: (s, sid, clearPrev) => this.bindSessionToSocket(s, sid, clearPrev),
        setSessionContext: (sid, ctx) => this.setSessionContext(sid, ctx),
        resolveValidatedWorkingDir: (dir) => this.resolveValidatedWorkingDir(dir),
        sanitizeUserInput: (text) =>
          applySensitiveRules(
            text,
            "input",
            this.workspace.getSnapshot().policies.guardrails.sensitive,
            this.vault?.getActiveSecrets() ?? [],
          ),
        resolvePendingClientTool: (callId, ok, result, error) => {
          const pending = this.pendingClientTools.get(callId);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.pendingClientTools.delete(callId);
          if (ok) pending.resolve(result);
          else pending.reject(new NangoError("INTERNAL", error ?? "Client tool failed"));
        },
        send: (s, msg) => this.send(s, msg),
      },
      ws,
      raw,
    );
  }
}
