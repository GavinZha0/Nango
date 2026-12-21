// Local development entry for the Nango Runtime Daemon (HTTP + WebSocket on 127.0.0.1:9310).
import { homedir } from "node:os";
import { join } from "node:path";
import { LocalFsToolProvider } from "@nango/domain-local-fs";
import { McpHubToolProvider } from "@nango/domain-mcp-hub";
import { NangoKernel } from "@nango/kernel";
import {
  BuiltinExecutor,
  ConfigStore,
  CredentialVault,
  LocalAuthManager,
  RuntimeGateway,
  ToolRegistry,
  TurnQueue,
  WorkspaceManager,
  createPlanExecuteStrategy,
  createReactStrategy,
  createSupervisorStrategy,
  resolveDefaultWorkspaceDir,
  resolveLanguageModel,
} from "./index.js";

function readCliArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

const dataDir = readCliArg("--data-dir") ?? join(homedir(), ".nango");
const spaceDir = readCliArg("--space-dir") ?? resolveDefaultWorkspaceDir();
const RUNTIME_PORT = 9310;

const kernel = new NangoKernel({ dataDir });
const turns = new TurnQueue();
const workspace = new WorkspaceManager(spaceDir);
const config = new ConfigStore(spaceDir);
const vault = new CredentialVault(dataDir);
const auth = new LocalAuthManager(dataDir);

workspace.syncSecurity(kernel.security);
workspace.startWatching();

// Unified ToolRegistry mounting local-fs and mcp-hub providers.
const tools = new ToolRegistry();
tools.register(
  new LocalFsToolProvider({
    defaultRoot: spaceDir,
    getAuthorizedPaths: () => config.getAuthorizedPaths(),
    getShellConfig: () => ({
      enabled: config.get("host.shell.enabled"),
      timeoutSec: config.get("host.shell.timeout_sec"),
      defaultShell: config.get("host.shell.default_shell"),
    }),
  }),
);
const mcpHub = new McpHubToolProvider({
  getServers: () => [...workspace.getSnapshot().mcpServers.values()],
  resolveCredential: (ref) => {
    const resolved = vault.resolveSecret(ref);
    if (!resolved) return null;
    return {
      secret: resolved.secret,
      headerName: resolved.record.metadata.headerName,
      envName: resolved.record.metadata.envName,
    };
  },
  getTimeouts: () => ({
    discoverySec: config.get("mcp.discovery_timeout_sec"),
    executionSec: config.get("mcp.execution_timeout_sec"),
  }),
});
tools.register(mcpHub);

const deps = {
  store: kernel.store,
  inbox: kernel.inbox,
  turns,
  resolveModel: (agentId: string) =>
    resolveLanguageModel({
      agent: workspace.getSnapshot().agents.get(agentId),
      config,
      vault,
    }),
  resolveTools: (
    agentId: string,
    ctx: Parameters<typeof tools.buildToolSet>[1] extends never
      ? never
      : {
          sessionId: string;
          task: { id: string };
          run: { id: string };
          workingDir: string | null;
          unattended: boolean;
        },
    signal: AbortSignal,
  ) => {
    const agent = workspace.getSnapshot().agents.get(agentId);
    return tools.buildToolSet(
      {
        agentId,
        allowedTools: agent?.allowedTools,
        deniedTools: agent?.deniedTools,
        allowWrites: agent?.allowWrites ?? false,
      },
      {
        sessionId: ctx.sessionId,
        taskId: ctx.task.id,
        runId: ctx.run.id,
        agentId,
        workingDir: ctx.workingDir,
        unattended: ctx.unattended,
        signal,
      },
    );
  },
  resolveSystem: (agentId: string) => {
    const base = workspace.getSnapshot().agents.get(agentId)?.systemPrompt ?? "";
    const userName = auth.getDisplayName();
    return userName ? `${base}\n\nUser's preferred name: ${userName}`.trim() : base || undefined;
  },
};

const exec = new BuiltinExecutor();
exec.registerStrategy(createReactStrategy(deps));
exec.registerStrategy(createSupervisorStrategy(deps));
exec.registerStrategy(createPlanExecuteStrategy(deps));
kernel.registerExecutor(exec);
kernel.boot();

const gateway = new RuntimeGateway({ kernel, turns, workspace, auth, config, vault });
const info = await gateway.start(RUNTIME_PORT);
console.log(`Nango Runtime listening on ${info.url} (workspace: ${spaceDir}, data: ${dataDir})`);

const shutdown = async () => {
  await gateway.close();
  await mcpHub.closeAll();
  workspace.stop();
  await kernel.shutdown();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
