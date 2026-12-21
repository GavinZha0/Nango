// Local development entry for the Nango Runtime Daemon (HTTP + WebSocket on 127.0.0.1:9310).
import { homedir } from "node:os";
import { join } from "node:path";
import { NangoKernel } from "@nango/kernel";
import { simulateReadableStream, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import {
  BuiltinExecutor,
  LocalAuthManager,
  RuntimeGateway,
  TurnQueue,
  WorkspaceManager,
  createPlanExecuteStrategy,
  createReactStrategy,
  createSupervisorStrategy,
  resolveDefaultWorkspaceDir,
} from "./index.js";

// Placeholder local echo model until the Credentials & Provider module is wired in P1.3.
function createDefaultModel(): LanguageModel {
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const last = [...prompt].reverse().find((m) => m.role === "user");
      const content = last?.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .map((p) =>
                  typeof p === "object" && p && "text" in p
                    ? String((p as { text: unknown }).text)
                    : "",
                )
                .join("")
            : JSON.stringify(content ?? "");
      const reply = `[Local Echo Mode — configure a model in Credentials once added]\n\nReceived: ${text}`;
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start" as const, id: "t1" },
            { type: "text-delta" as const, id: "t1", delta: reply },
            { type: "text-end" as const, id: "t1" },
            {
              type: "finish" as const,
              finishReason: { unified: "stop" as const, raw: "stop" },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 12, text: 12, reasoning: 0 },
              },
            },
          ],
        }),
      };
    },
  });
}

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
workspace.syncSecurity(kernel.security);
workspace.startWatching();

const auth = new LocalAuthManager(dataDir);
const model = createDefaultModel();
const deps = {
  store: kernel.store,
  inbox: kernel.inbox,
  turns,
  resolveModel: () => model,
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

const gateway = new RuntimeGateway({ kernel, turns, workspace, auth });
const info = await gateway.start(RUNTIME_PORT);
console.log(`Nango Runtime listening on ${info.url} (workspace: ${spaceDir}, data: ${dataDir})`);

const shutdown = async () => {
  await gateway.close();
  workspace.stop();
  await kernel.shutdown();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
