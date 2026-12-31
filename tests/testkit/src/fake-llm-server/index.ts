import { onTestFinished } from "vitest";
import { startFakeLlm as startFakeLlmRaw, type FakeLlmServer } from "./server.js";

export {
  fakeTurn,
  type ChatCompletionMessage,
  type ChatCompletionRequest,
  type FakeLlmServer,
  type FakeLlmTurn,
  type RecordedLlmRequest,
} from "./server.js";

export async function startFakeLlm(opts: { port?: number } = {}): Promise<FakeLlmServer> {
  const server = await startFakeLlmRaw(opts);
  try {
    onTestFinished(() => server.close());
  } catch {
    // Outside a Vitest test context; caller handles close().
  }
  return server;
}
