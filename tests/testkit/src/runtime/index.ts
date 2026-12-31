import {
  createRuntime,
  saveAgentFile,
  type CreateRuntimeOptions,
  type NangoRuntime,
} from "@nango/runtime";
import type {
  AgentDefinition,
  CanonicalEvent,
  ConfigValues,
  WsClientMessage,
  WsServerMessage,
} from "@nango/shared";
import { onTestFinished } from "vitest";
import WebSocket from "ws";
import { tempRoot, uniqueId, type TempRoot } from "../core/index.js";
import type { FakeLlmServer } from "../fake-llm-server/index.js";
import { llmCredential } from "../seed/index.js";

export interface ApiResponse<T = unknown> {
  status: number;
  ok: boolean;
  headers: Headers;
  body: T;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type WsRpcMessage = Extract<WsClientMessage, { requestId?: string }>;
type WsRpcInput = DistributiveOmit<WsRpcMessage, "requestId"> & { requestId?: string };

export class WsClient {
  readonly messages: WsServerMessage[] = [];
  private readonly waiters = new Set<() => void>();
  private readonly socket: WebSocket;
  private reqSeq = 0;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as WsServerMessage;
      this.messages.push(msg);
      for (const notify of this.waiters) notify();
    });
  }

  static async connect(wsUrl: string, headers?: Record<string, string>): Promise<WsClient> {
    const socket = new WebSocket(wsUrl, { headers });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    return new WsClient(socket);
  }

  send(msg: WsClientMessage): void {
    this.socket.send(JSON.stringify(msg));
  }

  async rpc<T = unknown>(msg: WsRpcInput, timeoutMs = 10_000): Promise<T> {
    const requestId = msg.requestId ?? `req-${++this.reqSeq}`;
    this.send({ ...msg, requestId } as WsClientMessage);
    const ack = await this.waitForMessage(
      (m): m is Extract<WsServerMessage, { type: "rpc.ack" }> =>
        m.type === "rpc.ack" && m.requestId === requestId,
      timeoutMs,
      `rpc.ack(${msg.type})`,
    );
    if (!ack.ok) {
      throw new Error(`WS RPC ${msg.type} failed [${ack.code}]: ${ack.error}`);
    }
    return ack.data as T;
  }

  async waitForEvent(
    eventType: CanonicalEvent["type"],
    predicate?: (event: CanonicalEvent) => boolean,
    timeoutMs = 10_000,
  ): Promise<CanonicalEvent> {
    const frame = await this.waitForMessage(
      (m): m is Extract<WsServerMessage, { type: "event" }> =>
        m.type === "event" && m.event.type === eventType && (!predicate || predicate(m.event)),
      timeoutMs,
      `event(${eventType})`,
    );
    return frame.event;
  }

  async waitForMessage<T extends WsServerMessage>(
    predicate: (msg: WsServerMessage) => msg is T,
    timeoutMs?: number,
    label?: string,
  ): Promise<T>;
  async waitForMessage(
    predicate: (msg: WsServerMessage) => boolean,
    timeoutMs?: number,
    label?: string,
  ): Promise<WsServerMessage>;
  async waitForMessage<T extends WsServerMessage = WsServerMessage>(
    predicate: (msg: WsServerMessage) => boolean,
    timeoutMs = 10_000,
    label = "ws message",
  ): Promise<T> {
    const existing = this.messages.find(predicate);
    if (existing) return existing as T;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(onMessage);
        reject(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`));
      }, timeoutMs);

      const onMessage = () => {
        const hit = this.messages.find(predicate);
        if (!hit) return;
        clearTimeout(timer);
        this.waiters.delete(onMessage);
        resolve(hit as T);
      };
      this.waiters.add(onMessage);
    });
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.socket.once("close", () => resolve());
      this.socket.close();
    });
  }
}

export class ApiClient {
  readonly baseUrl: string;
  readonly wsUrl: string;
  token?: string;
  userId?: string;
  email?: string;
  private readonly openSockets = new Set<WsClient>();

  constructor(baseUrl: string, token?: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.wsUrl = `${this.baseUrl.replace(/^http/, "ws")}/ws`;
    this.token = token;
  }

  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<ApiResponse<T>> {
    const headers: Record<string, string> = { ...extraHeaders };
    if (this.token && !headers.authorization) {
      headers.authorization = `Bearer ${this.token}`;
    }
    if (body !== undefined && !headers["content-type"]) {
      headers["content-type"] = "application/json";
    }
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // Non-JSON response body kept as raw text.
    }
    return { status: res.status, ok: res.ok, headers: res.headers, body: parsed as T };
  }

  get<T = unknown>(path: string): Promise<ApiResponse<T>> {
    return this.request<T>("GET", path);
  }

  post<T = unknown>(path: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>("POST", path, body);
  }

  put<T = unknown>(path: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>("PUT", path, body);
  }

  patch<T = unknown>(path: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>("PATCH", path, body);
  }

  delete<T = unknown>(path: string): Promise<ApiResponse<T>> {
    return this.request<T>("DELETE", path);
  }

  async ws(): Promise<WsClient> {
    const res = await this.post<{ ticket: string }>("/api/auth/ws-ticket");
    if (!res.ok || !res.body?.ticket) {
      throw new Error(`Failed to issue WS ticket (HTTP ${res.status})`);
    }
    const client = await WsClient.connect(
      `${this.wsUrl}?ticket=${encodeURIComponent(res.body.ticket)}`,
    );
    this.openSockets.add(client);
    return client;
  }

  async closeSockets(): Promise<void> {
    for (const sock of this.openSockets) {
      await sock.close();
    }
    this.openSockets.clear();
  }
}

export interface StartTestRuntimeOptions {
  root?: TempRoot;
  llm?: FakeLlmServer;
  llmCredentialName?: string;
  agents?: AgentDefinition[];
  settings?: Partial<ConfigValues>;
  watchWorkspace?: boolean;
  warmUp?: boolean;
}

export interface TestRuntimeHandle {
  readonly root: TempRoot;
  runtime: NangoRuntime;
  url: string;
  wsUrl: string;
  anon(): ApiClient;
  login(email: string, password: string): Promise<ApiClient>;
  admin(opts?: { email?: string; displayName?: string; password?: string }): Promise<ApiClient>;
  member(name?: string, opts?: { password?: string }): Promise<ApiClient>;
  restart(): Promise<void>;
  stop(): Promise<void>;
}

const DEFAULT_ADMIN_PASSWORD = "AdminPassword123!";
const DEFAULT_MEMBER_TEMP_PASSWORD = "TempPassword123!";
const DEFAULT_MEMBER_PASSWORD = "MemberPassword123!";

export async function startTestRuntime(
  opts: StartTestRuntimeOptions = {},
): Promise<TestRuntimeHandle> {
  const ownsRoot = !opts.root;
  const root = opts.root ?? tempRoot("nango-rt");

  if (opts.agents) {
    for (const agent of opts.agents) {
      saveAgentFile(root.spaceDir, agent.id, agent);
    }
  }

  const runtimeOpts: CreateRuntimeOptions = {
    homeDir: root.rootDir,
    dataDir: root.dataDir,
    spaceDir: root.spaceDir,
    watchWorkspace: opts.watchWorkspace ?? false,
    warmUp: opts.warmUp ?? false,
  };

  let runtime = createRuntime(runtimeOpts);
  if (opts.settings) {
    runtime.config.patch(opts.settings);
  }

  let started = await runtime.start(0);
  const clients: ApiClient[] = [];
  let cachedAdmin: ApiClient | null = null;
  let llmSeeded = false;
  let stopped = false;

  const track = (client: ApiClient): ApiClient => {
    clients.push(client);
    return client;
  };

  const handle: TestRuntimeHandle = {
    root,
    get runtime() {
      return runtime;
    },
    get url() {
      return started.url;
    },
    get wsUrl() {
      return `${started.url.replace(/^http/, "ws")}/ws`;
    },
    anon() {
      return track(new ApiClient(started.url));
    },
    async login(email, password) {
      const client = track(new ApiClient(started.url));
      const res = await client.post<{ token: string; user: { userId: string } }>(
        "/api/auth/login",
        { email, password },
      );
      if (!res.ok) {
        throw new Error(`Login failed (${res.status}): ${JSON.stringify(res.body)}`);
      }
      client.token = res.body.token;
      client.userId = res.body.user.userId;
      client.email = email;
      return client;
    },
    async admin(adminOpts = {}) {
      if (cachedAdmin) return cachedAdmin;
      const email = adminOpts.email ?? "admin@test.local";
      const displayName = adminOpts.displayName ?? "Test Admin";
      const password = adminOpts.password ?? DEFAULT_ADMIN_PASSWORD;
      const client = track(new ApiClient(started.url));
      const setup = await client.post<{ token: string; user: { userId: string } }>(
        "/api/auth/setup",
        { email, displayName, password },
      );
      if (setup.status === 409) {
        cachedAdmin = await handle.login(email, password);
        return cachedAdmin;
      }
      if (!setup.ok) {
        throw new Error(`Admin setup failed (${setup.status}): ${JSON.stringify(setup.body)}`);
      }
      client.token = setup.body.token;
      client.userId = setup.body.user.userId;
      client.email = email;
      cachedAdmin = client;

      if (opts.llm && !llmSeeded) {
        const credRes = await client.post(
          "/api/credentials",
          llmCredential({ name: opts.llmCredentialName ?? "test-llm", baseUrl: opts.llm.baseUrl }),
        );
        if (!credRes.ok) {
          throw new Error(
            `Failed to seed fake LLM credential (${credRes.status}): ${JSON.stringify(credRes.body)}`,
          );
        }
        llmSeeded = true;
      }

      return client;
    },
    async member(name = uniqueId("member"), memberOpts = {}) {
      const admin = await handle.admin();
      const email = `${name.toLowerCase()}@test.local`;
      const finalPassword = memberOpts.password ?? DEFAULT_MEMBER_PASSWORD;
      const created = await admin.post<{ user: { userId: string } }>("/api/auth/users", {
        email,
        displayName: name,
        tempPassword: DEFAULT_MEMBER_TEMP_PASSWORD,
        role: "member",
      });
      if (!created.ok) {
        throw new Error(
          `Create member failed (${created.status}): ${JSON.stringify(created.body)}`,
        );
      }

      const client = track(new ApiClient(started.url));
      const login = await client.post<{ token: string; user: { userId: string } }>(
        "/api/auth/login",
        { email, password: DEFAULT_MEMBER_TEMP_PASSWORD },
      );
      if (!login.ok) {
        throw new Error(`Member login failed (${login.status}): ${JSON.stringify(login.body)}`);
      }
      client.token = login.body.token;
      const changed = await client.post<{ token: string; user: { userId: string } }>(
        "/api/auth/change-password",
        { currentPassword: DEFAULT_MEMBER_TEMP_PASSWORD, newPassword: finalPassword },
      );
      if (!changed.ok) {
        throw new Error(
          `Member password change failed (${changed.status}): ${JSON.stringify(changed.body)}`,
        );
      }
      client.token = changed.body.token;
      client.userId = changed.body.user.userId;
      client.email = email;
      return client;
    },
    async restart() {
      for (const client of clients) await client.closeSockets();
      await runtime.stop();
      runtime = createRuntime(runtimeOpts);
      started = await runtime.start(0);
      cachedAdmin = null;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      for (const client of clients) await client.closeSockets();
      await runtime.stop();
      if (ownsRoot) root.cleanup();
    },
  };

  try {
    onTestFinished(() => handle.stop());
  } catch {
    // Outside a Vitest test context; caller handles stop().
  }

  return handle;
}
