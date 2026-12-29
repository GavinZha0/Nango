// Optional real-LLM smoke test. Run:
//   NANGO_LLM_API_KEY=... NANGO_LLM_BASE_URL=... NANGO_LLM_MODEL=... pnpm smoke:llm
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenAICompatible } from "../../packages/runtime/node_modules/@ai-sdk/openai-compatible/dist/index.js";
import { NangoKernel } from "../../packages/kernel/src/index.js";
import {
  BuiltinExecutor,
  createPlanExecuteStrategy,
  createReactStrategy,
  createSupervisorStrategy,
} from "../../packages/runtime/src/index.js";

const apiKey = process.env.NANGO_LLM_API_KEY;
const baseURL = process.env.NANGO_LLM_BASE_URL;
const modelId = process.env.NANGO_LLM_MODEL;

if (!apiKey || !baseURL || !modelId) {
  console.log(
    "Set NANGO_LLM_API_KEY, NANGO_LLM_BASE_URL, and NANGO_LLM_MODEL to run real-LLM smoke test.",
  );
  process.exit(0);
}

const provider = createOpenAICompatible({ name: "smoke", apiKey, baseURL });
const model = provider(modelId);
const dataDir = mkdtempSync(join(tmpdir(), "nango-smoke-"));

try {
  const kernel = new NangoKernel({ dataDir });
  const deps = {
    store: kernel.store,
    inbox: kernel.inbox,
    resolveModel: () => model,
    resolveDelegateTarget: (targetId: string) => ({
      agentId: targetId,
      executorKind: "builtin",
      strategy: "react" as const,
      approvalMode: null,
      approvalModeSource: null,
    }),
  };
  const exec = new BuiltinExecutor();
  exec.registerStrategy(createReactStrategy(deps));
  exec.registerStrategy(createSupervisorStrategy(deps));
  exec.registerStrategy(createPlanExecuteStrategy(deps));
  kernel.registerExecutor(exec);
  kernel.boot();

  const ses = kernel.createSession({ activeAgentId: "supervisor" });
  const task = kernel.submitTask({
    sessionId: ses.id,
    title: "Smoke Check",
    goal: "Reply with exactly: NANGO_SMOKE_OK",
    strategy: "react",
  });
  await kernel.waitForIdle();
  const done = kernel.store.getTaskOrThrow(task.id);
  console.log({ status: done.status, summary: done.outcomeSummary });
  await kernel.shutdown();
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
