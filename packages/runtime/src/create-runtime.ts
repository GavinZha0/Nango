// Shared composition root for the Nango Runtime Daemon (dev-server, desktop sidecar, and tests).
import { join } from "node:path";
import {
  CodeflowExecutor,
  LocalCodeflowStore,
  assembleCodeflowOutput,
  executeCodeflowScript,
  parseCodeflowSource,
  resolveCodeflowInputs,
} from "@nango/domain-codeflow";
import { DataSourceToolProvider, ParquetSlotCache } from "@nango/domain-datasource";
import { ExternalAgentHub } from "@nango/domain-executors";
import { LocalFsToolProvider } from "@nango/domain-local-fs";
import { MCP_MARKET_CATALOG, McpHubToolProvider } from "@nango/domain-mcp-hub";
import {
  OpenSandboxAdapter,
  PyodideRuntimeManager,
  PyodideSandboxAdapter,
  SandboxToolProvider,
} from "@nango/domain-sandbox";
import { SshConnectionPool, SshToolProvider } from "@nango/domain-ssh";
import { NangoKernel } from "@nango/kernel";
import {
  DEFAULT_DATA_SUBDIR,
  DEFAULT_SPACE_SUBDIR,
  createId,
  type CapabilityGrant,
} from "@nango/shared";
import { LocalArtifactStore } from "./artifacts/store.js";
import { ConfigStore } from "./config/store.js";
import { AuthResolver } from "./credentials/auth-resolver.js";
import {
  checkSqliteDataSourcePath,
  resolveDataSourceAuth,
  resolveSandboxApiKey,
  resolveSshAuth,
} from "./credentials/service-auth.js";
import { CredentialVault } from "./credentials/vault.js";
import { LocalAuthManager } from "./gateway/auth.js";
import { RuntimeGateway } from "./gateway/server.js";
import { registerProviderGuards } from "./guardrails/index.js";
import { computeSensitiveHoldBack } from "./guardrails/privacy.js";
import { createOutputRedactor, sanitizeExternalOutput } from "./guardrails/sanitize.js";
import { BuiltinExecutor } from "./harness/builtin-executor.js";
import { createPromptAssembler } from "./harness/prompt-composer.js";
import {
  createPlanExecuteStrategy,
  createReactStrategy,
  createSupervisorStrategy,
} from "./harness/strategies.js";
import { resolveSubmissionTarget, type ExternalAgentRef } from "./harness/target-resolver.js";
import { KbToolProvider } from "./kb/provider.js";
import { resolveContextWindowTokens, resolveLanguageModel } from "./llm/provider.js";
import { MemoryToolProvider } from "./memory/provider.js";
import { MemoryStore } from "./memory/store.js";
import { SkillToolProvider } from "./skills/provider.js";
import { CanvasToolProvider } from "./tools/canvas.js";
import { CodeflowToolProvider } from "./tools/codeflow.js";
import { ClientToolProvider } from "./tools/client-tools.js";
import { ToolInvoker } from "./tools/invoker.js";
import { ToolRegistry } from "./tools/registry.js";
import { OutputReaderToolProvider } from "./tools/results.js";
import { SandboxOutputRegistry } from "./tools/sandbox-outputs.js";
import { TimeToolProvider } from "./tools/time.js";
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
    redact: (text) => outputRedactor.redactText(text, { stripControlTags: true }),
  });
  externalHubRef.current = externalHub;

  workspace.syncSecurity(kernel.security, config.getAuthorizedPaths());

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
  const canvasToolsRef: { current: CanvasToolProvider | null } = { current: null };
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
    onMcpAppResult: (ev) => {
      canvasToolsRef.current?.emitMcpAppItem(ev);
    },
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
      resolveAuth: (ref, userId) => resolveSshAuth(vault, ref, userId),
    }),
  );
  const parquetCache = new ParquetSlotCache(dataDir);
  parquetCache.sweepStaleGenerations();
  tools.register(
    new DataSourceToolProvider({
      cache: parquetCache,
      getSources: () => workspace.getSnapshot().dataSources,
      getAgentDataSources: (agentId) => workspace.getSnapshot().agents.get(agentId)?.dataSources,
      getSkills: () => workspace.getSnapshot().skills,
      getAgentSkills: (agentId) => workspace.getSnapshot().agents.get(agentId)?.skills,
      isPathBlocked: (filePath) => checkSqliteDataSourcePath(kernel.security, filePath) !== null,
      resolveAuth: (ref, userId) => resolveDataSourceAuth(vault, ref, userId),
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
    getApiKey: () => resolveSandboxApiKey(vault, config.get("sandbox.opensandbox.api_key_ref")),
    getTtlMin: () => config.get("sandbox.opensandbox.ttl_min"),
  });
  const sandboxOutputs = new SandboxOutputRegistry({
    store: kernel.store,
    blobs: kernel.blobs,
    parquetCache,
  });
  const getSandboxAdapter = () =>
    config.get("sandbox.mode") === "opensandbox" ? openSandboxAdapter : pyodideAdapter;
  tools.register(
    new SandboxToolProvider({
      getAdapter: getSandboxAdapter,
      getSkills: () => workspace.getSnapshot().skills,
      getAgentSkills: (agentId) => workspace.getSnapshot().agents.get(agentId)?.skills,
      promoteOutputs: (rawOutputs, ctx) => sandboxOutputs.promoteOutputs(rawOutputs, ctx),
    }),
  );

  const memoryStore = new MemoryStore(spaceDir, () => vault.getActiveSecrets());
  const artifactStore = new LocalArtifactStore({
    spaceDir,
    store: kernel.store,
    blobs: kernel.blobs,
  });
  artifactStore.reconcileIndex();
  const codeflowStore = new LocalCodeflowStore(spaceDir);
  workspace.on("updated", () => {
    try {
      artifactStore.reconcileIndex();
    } catch {
      // Non-fatal: keep previous index if a transient write is in progress.
    }
  });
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
  const clientTools = new ClientToolProvider();
  tools.register(clientTools);
  const canvasTools = new CanvasToolProvider({
    store: kernel.store,
    blobs: kernel.blobs,
    parquetCache,
    sandboxOutputs,
    spaceDir,
    dataDir,
    emitEvent: (event) => {
      kernel.emit("event", event);
    },
  });
  canvasToolsRef.current = canvasTools;
  tools.register(canvasTools);
  registerProviderGuards(kernel.security, tools.listProviders());

  const outputRedactor = createOutputRedactor({
    getActiveSecrets: () => vault.getActiveSecrets(),
    getSensitiveConfig: () => workspace.getSnapshot().policies.guardrails.sensitive,
  });

  // Single shared ToolInvoker across agent loop, HITL resume, and MCP Inspector.
  const invoker = new ToolInvoker({
    security: kernel.security,
    blobs: kernel.blobs,
    resolveCallToolMeta: (toolName) => mcpHub.getToolMetadata(toolName),
    sanitizeOutput: (toolName, out, { origin, runId }) => {
      if (origin === "inspector") {
        return sanitizeExternalOutput(out, vault.getActiveSecrets(), {
          redactSecrets: true,
          stripControlTags: false,
        });
      }
      return outputRedactor.redactValue(out, {
        stripControlTags: true,
        scope: "tool_result",
        onHits: (hits) => {
          if (!runId) return;
          for (const hit of hits) {
            kernel.store.appendRunEvent(runId, 0, "guardrail.hit", {
              nodeId: "result.sensitive",
              ruleId: hit.ruleId,
              action: hit.action,
              scope: "tool_result",
              toolName,
              count: hit.count,
              preview: `Masked ${hit.ruleName} (${hit.count}x)`,
            });
          }
        },
      });
    },
  });

  const gatewayRef: { current: RuntimeGateway | null } = { current: null };

  const buildAgentGrant = (agentId: string, userId: string): CapabilityGrant => {
    const agent = workspace.getSnapshot().agents.get(agentId);
    return {
      agentId,
      userId,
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
      a2ui: agent?.a2ui ?? false,
      html: agent?.html ?? false,
      slides: agent?.slides ?? false,
      codeflow: agent?.codeflow ?? false,
    };
  };

  const { composeBlocksForAgent, previewAgentPrompt } = createPromptAssembler({
    getWorkspace: () => workspace.getSnapshot(),
    getExternalAgents: () => externalHub.getAgents(),
    getDisplayName: (userId) => auth.getDisplayName(userId),
    getSessionTimezone: (sessionId) => kernel.store.getSession(sessionId)?.timezone,
    buildAgentGrant,
    memoryStore,
    tools,
  });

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
    resolveDeniedTools: (agentId: string) =>
      workspace.getSnapshot().agents.get(agentId)?.deniedTools,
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
      return await tools.buildToolSet(buildAgentGrant(agentId, ctx.userId), {
        sessionId: ctx.sessionId,
        userId: ctx.userId,
        taskId: ctx.task.id,
        runId: ctx.run.id,
        agentId,
        workingDir: ctx.workingDir,
        unattended: ctx.unattended,
        timeoutMs: (agent?.toolTimeoutSec ?? 60) * 1000,
        signal,
      });
    },
    resolveCallToolMeta: (toolName: string) => mcpHub.getToolMetadata(toolName),
    redactText: (text: string, meta?: { runId?: string; stepNo?: number }) =>
      outputRedactor.redactText(text, {
        scope: "output",
        onHits: (hits, redactedText) => {
          if (!meta?.runId) return;
          const safePreview = (redactedText ?? "").slice(0, 120);
          for (const hit of hits) {
            kernel.store.appendRunEvent(meta.runId, meta.stepNo ?? 0, "guardrail.hit", {
              nodeId: "egress.sensitive",
              ruleId: hit.ruleId,
              action: hit.action,
              scope: "output",
              count: hit.count,
              preview: safePreview,
            });
          }
        },
      }),
    getRedactHoldBack: () =>
      computeSensitiveHoldBack(
        vault.getActiveSecrets(),
        workspace.getSnapshot().policies.guardrails.sensitive.rules,
      ),
    resolveSystem: (
      agentId: string,
      ctx: { sessionId: string; userId: string; run: { id: string } },
      mountedTools?: ReadonlySet<string>,
    ) => {
      return composeBlocksForAgent(agentId, {
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        mountedTools: mountedTools ?? new Set<string>(),
      }).system;
    },
    resolveTurnContext: (
      agentId: string,
      ctx: { sessionId: string; userId: string; run: { id: string }; unattended: boolean },
      mountedTools?: ReadonlySet<string>,
    ) => {
      const wsCtx = gatewayRef.current?.getWorkspaceContext(ctx.sessionId);
      return composeBlocksForAgent(agentId, {
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        mountedTools: mountedTools ?? new Set<string>(),
        unattended: ctx.unattended,
        workspaceContext: wsCtx,
      }).turnContext;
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
  const callReadOnlyMcpForCodeflow = async (
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => {
    const outcome = await invoker.invoke(
      {
        toolCallId: `cf_${Date.now()}`,
        name: toolName,
        args,
        isWrite: false,
        riskLevel: "low",
      },
      {
        origin: "codeflow",
        agentId: "codeflow",
        userId: "shared",
        unattended: true,
        workingDir: null,
        suspendPolicy: "deny",
        signal,
      },
      async (effectiveArgs, execSignal) =>
        mcpHub.invoke(toolName, effectiveArgs as Record<string, unknown>, {
          sessionId: "codeflow",
          userId: "shared",
          taskId: "codeflow",
          runId: "codeflow",
          agentId: "codeflow",
          workingDir: null,
          unattended: true,
          signal: execSignal,
        }),
    );
    if (outcome.kind === "denied") return { ok: false, error: outcome.reason };
    if (outcome.kind === "needs_approval") {
      return { ok: false, error: `MCP tool '${toolName}' requires approval.` };
    }
    return outcome.output.ok
      ? { ok: true, data: outcome.output.data }
      : { ok: false, error: outcome.output.error.message };
  };

  tools.register(
    new CodeflowToolProvider({
      store: kernel.store,
      blobs: kernel.blobs,
      codeflows: codeflowStore,
      parquetCache,
      getDataSources: () => workspace.getSnapshot().dataSources,
      resolveSharedCredential: (ref) => resolveDataSourceAuth(vault, ref),
      getSandboxAdapter,
      callReadOnlyMcp: callReadOnlyMcpForCodeflow,
      emitEvent: (ev) => kernel.emit("event", ev),
    }),
  );

  kernel.registerExecutor(exec);
  kernel.registerExecutor(
    new CodeflowExecutor({
      getDataSources: () => workspace.getSnapshot().dataSources,
      resolveSharedCredential: (ref) => resolveDataSourceAuth(vault, ref),
      parquetCache,
      blobs: kernel.blobs,
      getSandboxAdapter,
      callReadOnlyMcp: callReadOnlyMcpForCodeflow,
      resolvePublishedCode: async (ref) => {
        const detail = await codeflowStore.findBySlug(ref);
        return detail ? { code: detail.code, title: detail.title, slug: detail.slug } : null;
      },
    }),
  );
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
    artifacts: artifactStore,
    codeflows: codeflowStore,
    runCodeflowDirect: async ({ userId, code, title, inputs, signal }) => {
      const parsed = await parseCodeflowSource(code);
      const resolvedInputs = resolveCodeflowInputs(parsed.meta, inputs);
      const runId = createId("cfrun");
      const execOut = await executeCodeflowScript(
        code,
        resolvedInputs,
        {
          runId,
          userId,
          dataSources: workspace.getSnapshot().dataSources,
          resolveSharedCredential: (ref) => resolveDataSourceAuth(vault, ref),
          parquetCache,
          blobs: kernel.blobs,
          getSandboxAdapter,
          callReadOnlyMcp: callReadOnlyMcpForCodeflow,
        },
        { signal },
      );
      const { blocks, summary } = await assembleCodeflowOutput({
        results: execOut.results,
        view: parsed.view,
        steps: execOut.steps,
        durationMs: execOut.durationMs,
        userId,
        parquetCache,
      });
      return {
        runId,
        title: title ?? parsed.meta.title,
        inputs: resolvedInputs,
        blocks,
        steps: execOut.steps,
        summary,
        durationMs: execOut.durationMs,
      };
    },
    sshPool,
    parquetCache,
    sandboxRuntime,
    openSandbox: openSandboxAdapter,
    marketCatalog: MCP_MARKET_CATALOG,
    previewAgentPrompt,
  });
  gatewayRef.current = gateway;
  clientTools.setInvoker((req) => gateway.invokeClientTool(req));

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
