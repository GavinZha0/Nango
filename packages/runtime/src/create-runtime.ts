// Shared composition root for the Nango Runtime Daemon (dev-server, desktop sidecar, and tests).
import { join } from "node:path";
import {
  DataSourceToolProvider,
  ParquetSlotCache,
  formatAvailableDataSourcesPrompt,
} from "@nango/domain-datasource";
import { ExternalAgentHub } from "@nango/domain-executors";
import { LocalFsToolProvider } from "@nango/domain-local-fs";
import { MCP_MARKET_CATALOG, McpHubToolProvider } from "@nango/domain-mcp-hub";
import {
  OpenSandboxAdapter,
  PyodideRuntimeManager,
  PyodideSandboxAdapter,
  SandboxToolProvider,
} from "@nango/domain-sandbox";
import {
  SshConnectionPool,
  SshToolProvider,
  formatAvailableSshHostsPrompt,
} from "@nango/domain-ssh";
import { NangoKernel } from "@nango/kernel";
import { DEFAULT_DATA_SUBDIR, DEFAULT_SPACE_SUBDIR } from "@nango/shared";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { ConfigStore } from "./config/store.js";
import { AuthResolver, sanitizeExternalOutput } from "./credentials/auth-resolver.js";
import { CredentialVault } from "./credentials/vault.js";
import { LocalAuthManager } from "./gateway/auth.js";
import { resolveDataSourceAuthFromVault } from "./gateway/routes/datasources.js";
import { resolveSshAuthFromVault } from "./gateway/routes/ssh.js";
import { RuntimeGateway } from "./gateway/server.js";
import { registerDefaultGuards } from "./guardrails/index.js";
import { BuiltinExecutor } from "./harness/builtin-executor.js";
import { resolveSubmissionTarget, type ExternalAgentRef } from "./harness/target-resolver.js";
import {
  createPlanExecuteStrategy,
  createReactStrategy,
  createSupervisorStrategy,
} from "./harness/strategies.js";
import { KbToolProvider, formatAvailableKbsPrompt } from "./kb/provider.js";
import { resolveContextWindowTokens, resolveLanguageModel } from "./llm/provider.js";
import { MemoryToolProvider } from "./memory/provider.js";
import { MemoryStore } from "./memory/store.js";
import { SkillToolProvider, formatAvailableSkillsPrompt } from "./skills/provider.js";
import { ToolInvoker } from "./tools/invoker.js";
import { ToolRegistry } from "./tools/registry.js";
import { OutputReaderToolProvider } from "./tools/results.js";
import { TimeToolProvider, formatCurrentTimeTurnLine } from "./tools/time.js";
import { AsyncJobPoller } from "./triggers/async-poller.js";
import { ProactiveRuleEngine } from "./triggers/proactive-rule.js";
import { ScheduleToolProvider } from "./triggers/schedule-tools.js";
import { ScheduleTrigger } from "./triggers/schedule-trigger.js";
import { resolveDefaultHomeDir } from "./workspace/loader.js";
import { WorkspaceManager } from "./workspace/watcher.js";

export interface CreateRuntimeOptions {
  homeDir?: string;
  dataDir?: string;
  spaceDir?: string;
  port?: number;
  watchWorkspace?: boolean;
  warmUp?: boolean;
}

export interface NangoRuntime {
  readonly spaceDir: string;
  readonly dataDir: string;
  readonly kernel: NangoKernel;
  readonly gateway: RuntimeGateway;
  readonly workspace: WorkspaceManager;
  readonly config: ConfigStore;
  readonly vault: CredentialVault;
  readonly auth: LocalAuthManager;
  readonly mcpHub: McpHubToolProvider;
  readonly externalHub: ExternalAgentHub;
  readonly sshPool: SshConnectionPool;
  readonly proactiveRule: ProactiveRuleEngine;
  start(port?: number): Promise<{ port: number; url: string }>;
  stop(): Promise<void>;
}

const DEFAULT_RUNTIME_PORT = 9310;

export function createRuntime(opts: CreateRuntimeOptions = {}): NangoRuntime {
  const homeDir = opts.homeDir ?? resolveDefaultHomeDir();
  const dataDir = opts.dataDir ?? join(homeDir, DEFAULT_DATA_SUBDIR);
  const spaceDir = opts.spaceDir ?? join(homeDir, DEFAULT_SPACE_SUBDIR);
  const defaultPort = opts.port ?? DEFAULT_RUNTIME_PORT;
  const watchWorkspace = opts.watchWorkspace ?? true;
  const warmUp = opts.warmUp ?? true;

  const workspace = new WorkspaceManager(spaceDir);
  const config = new ConfigStore(spaceDir);
  const vault = new CredentialVault(dataDir);
  const authResolver = new AuthResolver(vault);
  const auth = new LocalAuthManager(dataDir);

  const externalHubRef: { current: ExternalAgentHub | null } = { current: null };
  const kernel = new NangoKernel({
    dataDir,
    resolveExecutorKind: (agentId) => externalHubRef.current?.resolveExecutorKind(agentId) ?? null,
  });

  const externalHub = new ExternalAgentHub({
    getEndpoints: () => [...workspace.getSnapshot().externalEndpoints.values()],
    resolveHeaders: async (ref, userId) => {
      if (!ref) return {};
      const resolved = await authResolver.resolve(ref, {
        allowedServiceTypes: ["agent"],
        userId,
      });
      return resolved?.headers ?? {};
    },
    getSessionMessages: (sessionId) => {
      const events = kernel.store.listSessionEvents(sessionId);
      const msgs: Array<{ role: string; content: string }> = [];
      for (const ev of events) {
        if (ev.eventType === "text.message" && ev.payload && typeof ev.payload === "object") {
          const p = ev.payload as { role?: string; text?: string };
          if ((p.role === "user" || p.role === "assistant") && typeof p.text === "string") {
            msgs.push({ role: p.role, content: p.text });
          }
        }
      }
      return msgs;
    },
    getLastExternalRef: (taskId) => kernel.store.getLastRunExternalRef(taskId) ?? null,
    getLastSessionExternalRef: (sessionId, agentId) =>
      kernel.store.getLastSessionExternalRef(sessionId, agentId) ?? null,
    isHostCliEnabled: () => config.get("host.shell.enabled"),
    defaultWorkingDir: spaceDir,
    redact: (text) => String(sanitizeExternalOutput(text, vault.getActiveSecrets())),
  });
  externalHubRef.current = externalHub;

  workspace.syncSecurity(kernel.security, config.getAuthorizedPaths());
  registerDefaultGuards(kernel.security, {
    getSshHosts: () => workspace.getSnapshot().sshHosts,
    getAgentSshHosts: (agentId) => workspace.getSnapshot().agents.get(agentId)?.sshHosts,
    getDataSources: () => workspace.getSnapshot().dataSources,
    getAgentDataSources: (agentId) => workspace.getSnapshot().agents.get(agentId)?.dataSources,
    getSandboxMode: () => config.get("sandbox.mode"),
  });

  const tools = new ToolRegistry();
  tools.register(
    new LocalFsToolProvider({
      defaultRoot: spaceDir,
      blockedPaths: [dataDir],
      getAuthorizedPaths: () => config.getAuthorizedPaths(),
      getShellConfig: () => ({
        enabled: config.get("host.shell.enabled"),
        timeoutSec: 60,
        defaultShell: config.get("host.shell.default_shell"),
      }),
    }),
  );
  const mcpHub = new McpHubToolProvider({
    getServers: () => [...workspace.getSnapshot().mcpServers.values()],
    getGroups: () => [...workspace.getSnapshot().toolGroups.values()],
    resolveAuth: (ref, authOpts) =>
      authResolver.resolve(ref, {
        allowedServiceTypes: authOpts?.serviceType === "openapi" ? ["openapi", "mcp"] : ["mcp"],
        userId: authOpts?.userId,
      }),
    getTimeouts: () => ({
      discoverySec: config.get("mcp.discovery_timeout_sec"),
      executionSec: 60,
      keepAliveSec: config.get("mcp.keep_alive_interval_sec"),
    }),
  });
  tools.register(mcpHub);
  tools.register(
    new SkillToolProvider({
      rootDir: spaceDir,
      getSkills: () => workspace.getSnapshot().skills,
    }),
  );
  tools.register(
    new KbToolProvider({
      rootDir: spaceDir,
      getKbs: () => workspace.getSnapshot().kbs,
      getAgentKbs: (agentId) => workspace.getSnapshot().agents.get(agentId)?.kbs,
      onChanged: () => workspace.reload(),
    }),
  );
  tools.register(
    new TimeToolProvider({
      getSessionTimeZone: (sessionId) => kernel.store.getSession(sessionId)?.timezone,
    }),
  );
  tools.register(
    new ScheduleToolProvider({
      rootDir: spaceDir,
      getSchedules: () => workspace.getSnapshot().schedules,
      getScheduleState: (id) => kernel.store.schedules.getScheduleState(id),
      hasExecutor: (kind) => kernel.hasExecutor(kind),
      resetScheduleState: (id) =>
        kernel.store.schedules.upsertScheduleState({
          scheduleId: id,
          lastFiredAt: null,
          lastError: null,
        }),
      deleteScheduleState: (id) => kernel.store.schedules.deleteScheduleState(id),
      onChanged: () => workspace.reload(),
    }),
  );
  const sshPool = new SshConnectionPool();
  tools.register(
    new SshToolProvider({
      pool: sshPool,
      defaultRoot: spaceDir,
      getHosts: () => workspace.getSnapshot().sshHosts,
      getAgentSshHosts: (agentId) => workspace.getSnapshot().agents.get(agentId)?.sshHosts,
      getSkills: () => workspace.getSnapshot().skills,
      getAgentSkills: (agentId) => workspace.getSnapshot().agents.get(agentId)?.skills,
      resolveAuth: (ref, userId) => resolveSshAuthFromVault(vault, ref, userId),
    }),
  );
  const parquetCache = new ParquetSlotCache(dataDir);
  tools.register(
    new DataSourceToolProvider({
      cache: parquetCache,
      getSources: () => workspace.getSnapshot().dataSources,
      getAgentDataSources: (agentId) => workspace.getSnapshot().agents.get(agentId)?.dataSources,
      getSkills: () => workspace.getSnapshot().skills,
      getAgentSkills: (agentId) => workspace.getSnapshot().agents.get(agentId)?.skills,
      isPathBlocked: (filePath) =>
        kernel.security.evaluateToolCall({
          toolName: "datasource_sqlite",
          args: { path: filePath },
          agentId: "system",
          unattended: false,
          workingDir: filePath,
          isWrite: false,
        }).action === "deny",
      resolveAuth: (ref, userId) => resolveDataSourceAuthFromVault(vault, ref, userId),
    }),
  );
  const sandboxRuntime = new PyodideRuntimeManager(dataDir, () =>
    config.get("sandbox.wasm.pyodide_version"),
  );
  const pyodideAdapter = new PyodideSandboxAdapter({
    dataDir,
    spaceDir,
    runtimeManager: sandboxRuntime,
    defaultMaxRssMb: () => config.get("sandbox.wasm.max_rss_mb"),
  });
  const openSandboxAdapter = new OpenSandboxAdapter({
    dataDir,
    spaceDir,
    getServerUrl: () => config.get("sandbox.opensandbox.url"),
    getImage: () => config.get("sandbox.opensandbox.image"),
    getApiKey: () => {
      const ref = config.get("sandbox.opensandbox.api_key_ref").trim();
      if (!ref) return undefined;
      const secret = vault.resolveSecret(ref);
      return secret?.payload.apiKey ?? secret?.payload.token ?? undefined;
    },
    getTtlSec: () => config.get("sandbox.opensandbox.ttl_sec"),
  });
  tools.register(
    new SandboxToolProvider({
      getAdapter: () =>
        config.get("sandbox.mode") === "opensandbox" ? openSandboxAdapter : pyodideAdapter,
      getSkills: () => workspace.getSnapshot().skills,
      getAgentSkills: (agentId) => workspace.getSnapshot().agents.get(agentId)?.skills,
    }),
  );

  const memoryStore = new MemoryStore(spaceDir, () => vault.getActiveSecrets());
  tools.register(
    new MemoryToolProvider({
      store: memoryStore,
      kernelStore: kernel.store,
      getAgentMemoryScope: (agentId) => workspace.getSnapshot().agents.get(agentId)?.memoryScope,
    }),
  );
  tools.register(
    new OutputReaderToolProvider({
      store: kernel.store,
      blobs: kernel.blobs,
    }),
  );

  // Single shared ToolInvoker across agent loop, HITL resume, and MCP Inspector.
  const invoker = new ToolInvoker({
    security: kernel.security,
    blobs: kernel.blobs,
    resolveCallToolMeta: (toolName) => mcpHub.getToolMetadata(toolName),
    sanitizeOutput: (_toolName, out, { origin }) =>
      sanitizeExternalOutput(out, vault.getActiveSecrets(), {
        redactSecrets: true,
        stripControlTags: origin !== "inspector",
      }),
  });

  const gatewayRef: { current: RuntimeGateway | null } = { current: null };

  const deps = {
    store: kernel.store,
    inbox: kernel.inbox,
    invoker,
    resolveModel: (agentId: string, ctx: { userId: string }) =>
      resolveLanguageModel({
        agent: workspace.getSnapshot().agents.get(agentId),
        vault,
        userId: ctx.userId,
      }),
    resolveLimits: (agentId: string, ctx: { userId: string }) => {
      const snap = workspace.getSnapshot();
      const agent = snap.agents.get(agentId);
      return {
        maxSteps: agent?.maxSteps,
        maxConsecutiveToolErrors: snap.policies.maxConsecutiveToolErrors,
        contextWindowTokens: resolveContextWindowTokens({ agent, vault, userId: ctx.userId }),
      };
    },
    resolveTools: async (
      agentId: string,
      ctx: {
        sessionId: string;
        userId: string;
        task: { id: string };
        run: { id: string };
        workingDir: string | null;
        unattended: boolean;
      },
      signal: AbortSignal,
    ) => {
      const agent = workspace.getSnapshot().agents.get(agentId);
      const built = await tools.buildToolSet(
        {
          agentId,
          userId: ctx.userId,
          allowedTools: agent?.allowedTools,
          deniedTools: agent?.deniedTools,
          mcpServers: agent?.mcpServers,
          toolGroups: agent?.toolGroups,
          toolDiscoveryMode: agent?.toolDiscoveryMode ?? "direct",
          skills: agent?.skills,
          kbs: agent?.kbs,
          sshHosts: agent?.sshHosts,
          dataSources: agent?.dataSources,
          allowWrites: agent?.allowWrites ?? false,
        },
        {
          sessionId: ctx.sessionId,
          userId: ctx.userId,
          taskId: ctx.task.id,
          runId: ctx.run.id,
          agentId,
          workingDir: ctx.workingDir,
          unattended: ctx.unattended,
          timeoutMs: (agent?.toolTimeoutSec ?? 60) * 1000,
          signal,
        },
      );

      // Non-destructive UI co-editing tools: propose/discard draft only; user clicks Save to persist.
      const coeditTools: ToolSet = {
        propose_page_edit: tool({
          description:
            "Propose a draft edit to the currently open editor on the left panel. Never persists automatically; the user reviews the diff and clicks Save.",
          inputSchema: z.object({
            resourceType: z.enum(["agent", "skill", "mcp", "kb"]),
            draftData: z.record(z.string(), z.unknown()),
          }),
          execute: async ({ resourceType, draftData }) => {
            const gw = gatewayRef.current;
            if (!gw) return { isError: true, message: "Gateway unavailable" };
            return await gw.invokeClientTool({
              sessionId: ctx.sessionId,
              taskId: ctx.task.id,
              name: "propose_page_edit",
              args: { resourceType, draftData },
            });
          },
        }),
        discard_page_edit: tool({
          description: "Discard uncommitted AI draft edits on the active editor.",
          inputSchema: z.object({
            resourceType: z.enum(["agent", "skill", "mcp", "kb"]),
          }),
          execute: async ({ resourceType }) => {
            const gw = gatewayRef.current;
            if (!gw) return { isError: true, message: "Gateway unavailable" };
            return await gw.invokeClientTool({
              sessionId: ctx.sessionId,
              taskId: ctx.task.id,
              name: "discard_page_edit",
              args: { resourceType },
            });
          },
        }),
      };

      return {
        tools: { ...built.tools, ...coeditTools },
        writeTools: built.writeTools,
        toolRisks: built.toolRisks,
      };
    },
    resolveCallToolMeta: (toolName: string) => mcpHub.getToolMetadata(toolName),
    sanitizeToolOutput: (_toolName: string, out: unknown) =>
      sanitizeExternalOutput(out, vault.getActiveSecrets()),
    redactText: (text: string) =>
      String(
        sanitizeExternalOutput(text, vault.getActiveSecrets(), {
          redactSecrets: true,
          stripControlTags: false,
        }),
      ),
    resolveSystem: (agentId: string, ctx: { sessionId: string; userId: string }) => {
      const parts: string[] = [];
      const snap = workspace.getSnapshot();
      const agent = snap.agents.get(agentId);
      if (agent?.systemPrompt) parts.push(agent.systemPrompt);
      const memSnapshot = memoryStore.getFrozenSnapshot(ctx.sessionId, {
        userId: ctx.userId,
        agentId,
        scope: agent?.memoryScope,
      });
      if (memSnapshot) parts.push(memSnapshot);
      const boundSkills = (agent?.skills ?? [])
        .map((ref) => snap.skills.get(ref) ?? [...snap.skills.values()].find((s) => s.name === ref))
        .filter((s): s is NonNullable<typeof s> => Boolean(s));
      const skillsPrompt = formatAvailableSkillsPrompt(boundSkills);
      if (skillsPrompt) parts.push(skillsPrompt);
      const boundKbs = (agent?.kbs ?? [])
        .map((ref) => snap.kbs.get(ref) ?? [...snap.kbs.values()].find((k) => k.name === ref))
        .filter((k): k is NonNullable<typeof k> => Boolean(k));
      const kbsPrompt = formatAvailableKbsPrompt(boundKbs);
      if (kbsPrompt) parts.push(kbsPrompt);
      const boundSshHosts = (agent?.sshHosts ?? [])
        .map(
          (ref) =>
            snap.sshHosts.get(ref) ?? [...snap.sshHosts.values()].find((h) => h.name === ref),
        )
        .filter((h): h is NonNullable<typeof h> => Boolean(h));
      const sshPrompt = formatAvailableSshHostsPrompt(boundSshHosts);
      if (sshPrompt) parts.push(sshPrompt);
      const boundDataSources = (agent?.dataSources ?? [])
        .map(
          (ref) =>
            snap.dataSources.get(ref) ?? [...snap.dataSources.values()].find((s) => s.name === ref),
        )
        .filter((s): s is NonNullable<typeof s> => Boolean(s));
      const dsPrompt = formatAvailableDataSourcesPrompt(boundDataSources);
      if (dsPrompt) parts.push(dsPrompt);
      if (agent?.role === "supervisor" || agentId === "supervisor") {
        const extCatalog = externalHub.formatCatalogPrompt();
        if (extCatalog) parts.push(extCatalog);
      }
      const userName = auth.getDisplayName(ctx.userId);
      if (userName) parts.push(`User's preferred name: ${userName}`);
      return parts.length ? parts.join("\n\n") : undefined;
    },
    resolveTurnContext: (_agentId: string, ctx: { sessionId: string; unattended: boolean }) => {
      const parts: string[] = [];
      const sessionTz = ctx.unattended
        ? undefined
        : kernel.store.getSession(ctx.sessionId)?.timezone;
      parts.push(formatCurrentTimeTurnLine(sessionTz));
      const wsCtx = gatewayRef.current?.getWorkspaceContext(ctx.sessionId);
      if (wsCtx) {
        parts.push(`## Active Workspace Context (read-only)\n${JSON.stringify(wsCtx)}`);
      }
      return parts.join("\n\n");
    },
    resolveDelegateTarget: (targetId: string) =>
      resolveSubmissionTarget({
        workspace: workspace.getSnapshot(),
        externalAgents: externalHub.getAgents() as ExternalAgentRef[],
        targetId,
      }),
  };

  const exec = new BuiltinExecutor();
  exec.registerStrategy(createReactStrategy(deps));
  exec.registerStrategy(createSupervisorStrategy(deps));
  exec.registerStrategy(createPlanExecuteStrategy(deps));
  kernel.registerExecutor(exec);
  for (const extExec of externalHub.getExecutors()) {
    kernel.registerExecutor(extExec);
  }

  const asyncPoller = new AsyncJobPoller({ kernel });
  asyncPoller.register("a2a", async (task, _meta, signal) => {
    const ref = kernel.store.getLastRunExternalRef(task.id);
    if (!ref?.remoteTaskId) return { state: "failed" };
    const res = await externalHub.a2a.pollTask(ref, signal);
    return { state: res.state, eventType: "a2a.task.updated", payload: res };
  });

  const scheduleTrigger = new ScheduleTrigger({
    kernel,
    getSchedules: () => [...workspace.getSnapshot().schedules.values()],
    resolveTarget: (sched) =>
      resolveSubmissionTarget({
        workspace: workspace.getSnapshot(),
        externalAgents: externalHub.getAgents() as ExternalAgentRef[],
        targetType: sched.targetType,
        targetId: sched.targetId,
      }),
  });

  const proactiveRule = new ProactiveRuleEngine({
    kernel,
    rule: () => {
      let eventTypes: string[] = [];
      try {
        const parsed = JSON.parse(config.get("proactive.event_types")) as unknown;
        if (Array.isArray(parsed)) {
          eventTypes = parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
        }
      } catch {
        eventTypes = [];
      }
      return {
        id: "default-proactive-rule",
        enabled: config.get("proactive.enabled"),
        eventTypes,
        targetAgentId: kernel.defaultAgentId,
      };
    },
    resolveTarget: (targetId) =>
      resolveSubmissionTarget({
        workspace: workspace.getSnapshot(),
        externalAgents: externalHub.getAgents() as ExternalAgentRef[],
        targetId,
      }),
  });

  const gateway = new RuntimeGateway({
    kernel,
    workspace,
    auth,
    invoker,
    config,
    vault,
    mcpHub,
    externalHub,
    scheduleTrigger,
    memory: memoryStore,
    sshPool,
    sandboxRuntime,
    openSandbox: openSandboxAdapter,
    marketCatalog: MCP_MARKET_CATALOG,
  });
  gatewayRef.current = gateway;

  let stopped = false;

  return {
    spaceDir,
    dataDir,
    kernel,
    gateway,
    workspace,
    config,
    vault,
    auth,
    mcpHub,
    externalHub,
    sshPool,
    proactiveRule,
    async start(port?: number) {
      if (watchWorkspace) workspace.startWatching();
      kernel.boot();
      asyncPoller.start();
      scheduleTrigger.start();
      proactiveRule.start();
      const info = await gateway.start(port ?? defaultPort);
      kernel.setDaemonPort(info.port);
      if (warmUp) {
        // Non-blocking startup warm-up: discover enabled MCP servers & external endpoints in background.
        void mcpHub.discoverAll().then((servers) => gateway.broadcastMcpHealth(servers));
        void externalHub.discoverAll();
      }
      return info;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      // CONTRACT: Stop triggers and intake first, drain active runs while providers remain live,
      // close providers, and release the data-dir lock last so no second daemon starts mid-teardown.
      try {
        proactiveRule.stop();
        scheduleTrigger.stop();
        asyncPoller.stop();
        workspace.stop();
        await gateway.close();
        await kernel.shutdown({ releaseLock: false });
        await openSandboxAdapter.closeAll();
        sshPool.closeAll();
        await mcpHub.closeAll();
      } finally {
        kernel.releaseLock();
      }
    },
  };
}
