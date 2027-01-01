import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NangoKernel } from "@nango/kernel";
import type { CanonicalEvent } from "@nango/shared";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import {
  BuiltinExecutor,
  MAX_STREAM_HOLD_BACK,
  computeSecretHoldBack,
  createReactStrategy,
  createStreamRedactor,
} from "../../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-stream-redact-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("stream-redactor", () => {
  it("redacts secrets split across arbitrary delta boundaries without leaking raw fragments", () => {
    const secret = "sk-live-SUPERSECRET987654";
    const redactor = createStreamRedactor({
      redact: (t) => t.replaceAll(secret, "[REDACTED]"),
      holdBack: computeSecretHoldBack([secret]),
    });

    const deltas = ["Here is the key: sk-live-", "SUPER", "SECRET987654 and more text."];
    const emitted: string[] = [];
    for (const d of deltas) {
      const out = redactor.push(d);
      if (out) emitted.push(out);
    }
    const tail = redactor.flush();
    if (tail) emitted.push(tail);

    for (const chunk of emitted) {
      expect(chunk).not.toContain("SUPERSECRET");
      expect(chunk).not.toContain("sk-live-");
    }
    expect(emitted.join("")).toBe("Here is the key: [REDACTED] and more text.");
  });

  it("caps holdBack at MAX_STREAM_HOLD_BACK so large PEM keys do not stall streaming", () => {
    const hugePem = `-----BEGIN PRIVATE KEY-----\n${"A".repeat(2000)}\n-----END PRIVATE KEY-----`;
    expect(computeSecretHoldBack([hugePem])).toBe(MAX_STREAM_HOLD_BACK);
    expect(computeSecretHoldBack(["short"])).toBe(0);
  });

  it("prevents split secrets from leaking in agent-loop text.delta and reasoning.delta events", async () => {
    const dataDir = makeTemp();
    const kernel = new NangoKernel({ dataDir });
    const secret = "sk-split-token-XYZ123456";
    const events: CanonicalEvent[] = [];
    kernel.on("event", (e: CanonicalEvent) => events.push(e));

    try {
      const model = new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: "reasoning-start", id: "r1" },
              { type: "reasoning-delta", id: "r1", delta: "Checking sk-split-to" },
              { type: "reasoning-delta", id: "r1", delta: "ken-XYZ123456 now." },
              { type: "reasoning-end", id: "r1" },
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "Token: sk-split-" },
              { type: "text-delta", id: "t1", delta: "token-XYZ123456!" },
              { type: "text-end", id: "t1" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: undefined },
                usage: {
                  inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
              },
            ],
          }),
        }),
      });

      const exec = new BuiltinExecutor();
      exec.registerStrategy(
        createReactStrategy({
          store: kernel.store,
          inbox: kernel.inbox,
          resolveModel: () => model,
          redactText: (t) => t.replaceAll(secret, "[REDACTED]"),
          getRedactHoldBack: () => computeSecretHoldBack([secret]),
        }),
      );
      kernel.registerExecutor(exec);
      kernel.boot();

      const session = kernel.createSession({ activeAgentId: "assistant" });
      const task = kernel.submitTask({
        sessionId: session.id,
        title: "echo",
        goal: "echo",
      });
      await kernel.waitForIdle();

      expect(kernel.store.getTaskOrThrow(task.id).status).toBe("completed");

      const assistantMsg = kernel.store
        .listTaskEvents(task.id)
        .find(
          (e) =>
            e.eventType === "text.message" && (e.payload as { role?: string }).role === "assistant",
        );
      expect(String((assistantMsg?.payload as { text?: string })?.text)).toBe("Token: [REDACTED]!");

      const textDeltas = events
        .filter((e) => e.type === "text.delta")
        .map((e) => String((e.payload as { delta?: string }).delta ?? ""));
      const reasoningDeltas = events
        .filter((e) => e.type === "reasoning.delta")
        .map((e) => String((e.payload as { delta?: string }).delta ?? ""));

      for (const d of [...textDeltas, ...reasoningDeltas]) {
        expect(d).not.toContain("sk-split-");
        expect(d).not.toContain("XYZ123456");
      }
      expect(textDeltas.join("")).toBe("Token: [REDACTED]!");
      expect(reasoningDeltas.join("")).toBe("Checking [REDACTED] now.");
    } finally {
      await kernel.shutdown();
    }
  });
});
