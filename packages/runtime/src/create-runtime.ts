// Shared composition root for the Nango Runtime Daemon (dev-server, desktop sidecar, and tests).
import { join } from "node:path";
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
  toolError,
  type CapabilityGrant,
  type PromptBlock,
} from "@nango/shared";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { ConfigStore } from "./config/store.js";
import { AuthResolver } from "./credentials/auth-resolver.js";
import {
  applySensitiveRules,
  applySensitiveRulesToValue,
  computeSensitiveHoldBack,
} from "./guardrails/privacy.js";
import { sanitizeExternalOutput } from "./guardrails/sanitize.js";
import { CredentialVault } from "./credentials/vault.js";
import { LocalAuthManager } from "./gateway/auth.js";
import { resolveDataSourceAuthFromVault } from "./gateway/routes/datasources.js";
import { resolveSshAuthFromVault } from "./gateway/routes/ssh.js";
import { RuntimeGateway } from "./gateway/server.js";
import { registerProviderGuards } from "./guardrails/index.js";
import { BuiltinExecutor } from "./harness/builtin-executor.js";
import { composePromptBlocks, type ComposedPromptBlocks } from "./harness/prompt-composer.js";
import { resolveSubmissionTarget, type ExternalAgentRef } from "./harness/target-resolver.js";
import {
  createPlanExecuteStrategy,
  createReactStrategy,
  createSupervisorStrategy,
  describeStrategyPhase,
} from "./harness/strategies.js";
import { KbToolProvider } from "./kb/provider.js";
import { resolveContextWindowTokens, resolveLanguageModel } from "./llm/provider.js";
import { MemoryToolProvider } from "./memory/provider.js";
import { MemoryStore } from "./memory/store.js";
import { SkillToolProvider } from "./skills/provider.js";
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
    redact: (text) => {
      const scrubbed = String(sanitizeExternalOutput(text, vault.getActiveSecrets()));
      return applySensitiveRules(
        scrubbed,
        "output",
        workspace.getSnapshot().policies.guardrails.sensitive,
      ).text;
    },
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
  registerProviderGuards(kernel.security, tools.listProviders());

  // Single shared ToolInvoker across agent loop, HITL resume, and MCP Inspector.
  const invoker = new ToolInvoker({
    security: kernel.security,
    blobs: kernel.blobs,
    resolveCallToolMeta: (toolName) => mcpHub.getToolMetadata(toolName),
    sanitizeOutput: (toolName, out, { origin, runId }) => {
      const scrubbed = sanitizeExternalOutput(out, vault.getActiveSecrets(), {
        redactSecrets: true,
        stripControlTags: origin !== "inspector",
      });
      if (origin === "inspector") return scrubbed;
      const res = applySensitiveRulesToValue(
        scrubbed,
        "tool_result",
        workspace.getSnapshot().policies.guardrails.sensitive,
      );
      if (runId && res.hits.length > 0) {
        for (const hit of res.hits) {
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
      }
      return res.value;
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
    };
  };

  const composeBlocksForAgent = (
    agentId: string,
    composeOpts: {
      userId: string;
      sessionId?: string;
      mountedTools: ReadonlySet<string>;
      unattended?: boolean;
      timezone?: string | null;
      workspaceContext?: unknown;
    },
  ): ComposedPromptBlocks => {
    const snap = workspace.getSnapshot();
    const agent = snap.agents.get(agentId);
    const grant = buildAgentGrant(agentId, composeOpts.userId);
    const blocks: PromptBlock[] = [];

    if (agent?.systemPrompt) {
      blocks.push({
        id: "agent.instructions",
        slot: "instructions",
        placement: "system",
        source: "agent",
        text: agent.systemPrompt,
      });
    }

    if (composeOpts.sessionId) {
      const memSnapshot = memoryStore.getFrozenSnapshot(composeOpts.sessionId, {
        userId: composeOpts.userId,
        agentId,
        scope: agent?.memoryScope,
      });
      if (memSnapshot) {
        blocks.push({
          id: "memory.snapshot",
          slot: "memory",
          placement: "system",
          source: "memory",
          text: memSnapshot,
        });
      }
    } else {
      const userMem = memoryStore.read("user", { userId: composeOpts.userId }).content.trim();
      const sharedMem = memoryStore
        .read("memory", { userId: composeOpts.userId, agentId, scope: agent?.memoryScope })
        .content.trim();
      const memParts: string[] = [];
      if (userMem) memParts.push(`### User Profile (USER.md)\n${userMem}`);
      if (sharedMem) memParts.push(`### Shared Memory (MEMORY.md)\n${sharedMem}`);
      if (memParts.length > 0) {
        blocks.push({
          id: "memory.snapshot",
          slot: "memory",
          placement: "system",
          source: "memory",
          title: "Cross-Session Memory (Frozen Snapshot)",
          text: memParts.join("\n\n"),
        });
      }
    }

    blocks.push(...tools.collectPromptBlocks(grant, composeOpts.mountedTools));

    if (composeOpts.mountedTools.size > 0) {
      blocks.push({
        id: "tool.error_policy",
        slot: "capabilities",
        placement: "system",
        source: "runtime",
        title: "Tool Error Handling",
        text: [
          "- When a tool returns an error, inspect `code`, `message`, and `hint` before acting; do not retry the exact same call with identical arguments.",
          "- `INTERRUPTED` means the tool's side-effect outcome is unknown — verify external state before deciding whether to retry.",
          "- `POLICY_DENIED` or `APPROVAL_DENIED` means the action is forbidden or rejected — do not try to work around the restriction; explain it to the user.",
        ].join("\n"),
      });
    }

    // Delegation catalog (built-in + external agents) and concise delegation guide.
    const catalogLines: string[] = [];
    for (const a of snap.agents.values()) {
      if (a.id === agentId) continue;
      const desc = a.description?.trim() ? ` — ${a.description.trim().slice(0, 160)}` : "";
      catalogLines.push(`- \`${a.id}\` (${a.name})${desc}`);
    }
    for (const ext of externalHub.getAgents()) {
      const desc = ext.description?.trim() ? ` — ${ext.description.trim().slice(0, 160)}` : "";
      catalogLines.push(`- \`${ext.id}\` (${ext.name}, external)${desc}`);
    }
    if (catalogLines.length > 0) {
      blocks.push({
        id: "agents.catalog",
        slot: "delegation",
        placement: "system",
        source: "orchestration",
        title: "Available Agents",
        text: catalogLines.join("\n"),
        requiresTools: ["delegate"],
      });
    }
    blocks.push({
      id: "delegation.guide",
      slot: "delegation",
      placement: "system",
      source: "orchestration",
      title: "Delegation Guide",
      text: [
        "- Answer directly when delegation adds no specialist value.",
        "- Use `delegate(mode='sync')` when you need the specialist's result to continue and synthesize.",
        "- Use `delegate(mode='async')` for long-running background work where the user only needs a notification on completion.",
        "- Use `delegate_parallel` only for independent subtasks that do not depend on each other.",
      ].join("\n"),
      requiresTools: ["delegate"],
    });

    const userName = auth.getDisplayName(composeOpts.userId);
    if (userName) {
      blocks.push({
        id: "user.profile",
        slot: "user",
        placement: "system",
        source: "auth",
        text: `User's preferred name: ${userName}`,
      });
    }

    const sessionTz = composeOpts.unattended
      ? undefined
      : (composeOpts.timezone ??
        (composeOpts.sessionId
          ? kernel.store.getSession(composeOpts.sessionId)?.timezone
          : undefined));
    blocks.push({
      id: "time.current",
      slot: "time",
      placement: "turn",
      source: "time",
      text: formatCurrentTimeTurnLine(sessionTz),
    });

    if (composeOpts.workspaceContext) {
      blocks.push({
        id: "workspace.context",
        slot: "workspace",
        placement: "turn",
        source: "workspace",
        title: "Active Workspace Context (read-only)",
        text: JSON.stringify(composeOpts.workspaceContext),
      });
    }

    return composePromptBlocks(blocks, composeOpts.mountedTools);
  };

  const previewAgentPrompt = async (
    agentId: string,
    userId: string,
    timezone?: string | null,
    phase?: string,
  ): Promise<
    | (ComposedPromptBlocks & {
        agentId: string;
        strategy: string;
        phase: string;
        availablePhases: string[];
        mountedTools: string[];
      })
    | null
  > => {
    const snap = workspace.getSnapshot();
    const agent = snap.agents.get(agentId);
    if (!agent) return null;
    const grant = buildAgentGrant(agentId, userId);
    const strategy =
      agent.strategy ??
      (agent.role === "supervisor" || agentId === "supervisor" ? "supervisor" : "react");
    const phaseSpec = describeStrategyPhase(strategy, phase, {
      unattended: false,
      deniedTools: agent.deniedTools,
    });
    const mounted = phaseSpec.includeProviderTools
      ? await tools.resolveMountedToolNames(grant)
      : new Set<string>();
    for (const name of phaseSpec.strategyTools) {
      mounted.add(name);
    }
    if (phaseSpec.includeCoeditTools) {
      mounted.add("propose_page_edit");
      mounted.add("discard_page_edit");
    }
    const composed = composeBlocksForAgent(agentId, {
      userId,
      mountedTools: mounted,
      unattended: false,
      timezone,
    });
    if (phaseSpec.extraSystemInstruction) {
      const extraText = phaseSpec.extraSystemInstruction;
      const extraBlock = {
        id: `strategy.${phaseSpec.phase}`,
        slot: "instructions" as const,
        placement: "system" as const,
        source: "orchestration",
        text: extraText,
        chars: extraText.length,
        tokenEstimate: Math.ceil(extraText.length / 4),
        truncated: false,
      };
      composed.blocks.push(extraBlock);
      composed.system = composed.system ? `${composed.system}\n\n${extraText}` : extraText;
      composed.totalChars += extraBlock.chars;
      composed.totalTokenEstimate += extraBlock.tokenEstimate;
    }
    return {
      agentId,
      strategy,
      phase: phaseSpec.phase,
      availablePhases: [...phaseSpec.availablePhases],
      mountedTools: [...mounted].sort(),
      ...composed,
    };
  };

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
      const built = await tools.buildToolSet(buildAgentGrant(agentId, ctx.userId), {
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
            if (!gw) return toolError("UNAVAILABLE", "Gateway unavailable");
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
            if (!gw) return toolError("UNAVAILABLE", "Gateway unavailable");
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
        untrustedTools: built.untrustedTools,
      };
    },
    resolveCallToolMeta: (toolName: string) => mcpHub.getToolMetadata(toolName),
    redactText: (text: string, meta?: { runId?: string; stepNo?: number }) => {
      const scrubbed = String(
        sanitizeExternalOutput(text, vault.getActiveSecrets(), {
          redactSecrets: true,
          stripControlTags: false,
        }),
      );
      const res = applySensitiveRules(
        scrubbed,
        "output",
        workspace.getSnapshot().policies.guardrails.sensitive,
      );
      if (meta?.runId && res.hits.length > 0) {
        const safePreview = res.text.slice(0, 120);
        for (const hit of res.hits) {
          kernel.store.appendRunEvent(meta.runId, meta.stepNo ?? 0, "guardrail.hit", {
            nodeId: "egress.sensitive",
            ruleId: hit.ruleId,
            action: hit.action,
            scope: "output",
            count: hit.count,
            preview: safePreview,
          });
        }
      }
      return res.text;
    },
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
    previewAgentPrompt,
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
