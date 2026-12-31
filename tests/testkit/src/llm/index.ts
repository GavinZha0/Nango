import { simulateReadableStream, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";

export type ScriptedTurn =
  | { kind: "text"; text: string; reasoning?: string; finishReason?: "stop" | "length" }
  | {
      kind: "toolCall";
      toolName: string;
      args: Record<string, unknown>;
      toolCallId?: string;
      text?: string;
    }
  | { kind: "error"; error: Error | string };

export const turn = {
  text(
    text: string,
    opts?: { reasoning?: string; finishReason?: "stop" | "length" },
  ): ScriptedTurn {
    return { kind: "text", text, reasoning: opts?.reasoning, finishReason: opts?.finishReason };
  },
  reasoning(reasoning: string, text = ""): ScriptedTurn {
    return { kind: "text", text, reasoning };
  },
  toolCall(
    toolName: string,
    args: Record<string, unknown>,
    opts?: { toolCallId?: string; text?: string },
  ): ScriptedTurn {
    return { kind: "toolCall", toolName, args, toolCallId: opts?.toolCallId, text: opts?.text };
  },
  error(error: Error | string): ScriptedTurn {
    return { kind: "error", error };
  },
};

export interface ScriptedModelHandle {
  readonly model: LanguageModel;
  readonly calls: unknown[];
}

const DEFAULT_USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

export function scriptedModel(turns: ScriptedTurn[]): ScriptedModelHandle {
  const queue = [...turns];
  const calls: unknown[] = [];
  let seq = 0;

  const model = new MockLanguageModelV4({
    doStream: async (options: unknown) => {
      calls.push(options);
      const next = queue.shift();
      if (!next) {
        throw new Error(`scriptedModel exhausted after ${calls.length - 1} call(s)`);
      }
      if (next.kind === "error") {
        throw next.error instanceof Error ? next.error : new Error(next.error);
      }

      seq += 1;
      const chunks: Array<Record<string, unknown>> = [];

      if (next.kind === "text") {
        if (next.reasoning) {
          const rid = `r-${seq}`;
          chunks.push({ type: "reasoning-start", id: rid });
          chunks.push({ type: "reasoning-delta", id: rid, delta: next.reasoning });
          chunks.push({ type: "reasoning-end", id: rid });
        }
        if (next.text) {
          const tid = `t-${seq}`;
          chunks.push({ type: "text-start", id: tid });
          chunks.push({ type: "text-delta", id: tid, delta: next.text });
          chunks.push({ type: "text-end", id: tid });
        }
        const reason = next.finishReason ?? "stop";
        chunks.push({
          type: "finish",
          finishReason: { unified: reason, raw: reason },
          usage: DEFAULT_USAGE,
        });
      } else {
        if (next.text) {
          const tid = `t-${seq}`;
          chunks.push({ type: "text-start", id: tid });
          chunks.push({ type: "text-delta", id: tid, delta: next.text });
          chunks.push({ type: "text-end", id: tid });
        }
        chunks.push({
          type: "tool-call",
          toolCallId: next.toolCallId ?? `call_${seq}`,
          toolName: next.toolName,
          input: JSON.stringify(next.args),
        });
        chunks.push({
          type: "finish",
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: DEFAULT_USAGE,
        });
      }

      return {
        stream: simulateReadableStream({
          // QUIRK: MockLanguageModelV4 stream part union is wider than our minimal subset.
          chunks: chunks as never[],
        }),
      };
    },
  });

  return { model, calls };
}
