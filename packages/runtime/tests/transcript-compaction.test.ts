import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NangoKernel } from "@nango/kernel";
import { simulateReadableStream, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BuiltinExecutor,
  compactMessages,
  composePrompt,
  createReactStrategy,
  createSupervisorStrategy,
} from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-transcript-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function streamChunks(chunks: Parameters<typeof simulateReadableStream>[0]["chunks"]) {
  return { stream: simulateReadableStream({ chunks }) };
}

const FINISH_STOP = {
  type: "finish" as const,
  finishReason: { unified: "stop" as const, raw: "stop" },
  usage: {
    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  },
};

describe("Transcript replay, deferred ask results, and token-based compaction", () => {
  it("keeps fresh tool results intact under budget without false BlobStore hints", () => {
    const marker = "__TAIL_MARKER_END__";
    const payload = `${"x".repeat(5_000)}${marker}`;
    const res = compactMessages([
      { role: "user", content: "Read the file" },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "tc_1", toolName: "read_file", input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc_1",
            toolName: "read_file",
            output: { type: "text", value: payload },
          },
        ],
      },
    ]);
    expect(res.compacted).toBe(false);
    expect(JSON.stringify(res.messages)).toContain(marker);
    expect(JSON.stringify(res.messages)).not.toContain("full output in BlobStore");
  });

  it("replays grouped text+parallel tool calls faithfully across restart, returns ask as deferred tool-result, and keeps system prompt cache-stable", async () => {
    const dir = makeTemp();
    let capturedResumePrompt: unknown[] = [];

    const makeModel = (phase: "before" | "after") =>
      new MockLanguageModelV4({
        doStream: async (opts) => {
          if (phase === "before") {
            return streamChunks([
              { type: "text-start", id: "txt1" },
              { type: "text-delta", id: "txt1", delta: "Checking both now." },
              { type: "text-end", id: "txt1" },
              {
                type: "tool-call",
                toolCallId: "tc_read_a",
                toolName: "read_info",
                input: JSON.stringify({}),
              },
              {
                type: "tool-call",
                toolCallId: "tc_write_b",
                toolName: "write_note",
                input: JSON.stringify({ text: "saved" }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: {
                  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 10, text: 10, reasoning: 0 },
                },
              },
            ]);
          }
          capturedResumePrompt = opts.prompt;
          return streamChunks([
            { type: "text-start", id: "txt2" },
            { type: "text-delta", id: "txt2", delta: "All done." },
            { type: "text-end", id: "txt2" },
            FINISH_STOP,
          ]);
        },
      });

    const makeTools = () => ({
      tools: {
        read_info: tool({
          description: "Read info",
          inputSchema: z.object({}),
          execute: async () => ({ info: "alpha" }),
        }),
        write_note: tool({
          description: "Write note",
          inputSchema: z.object({ text: z.string() }),
          execute: async () => ({ written: true }),
        }),
      },
      writeTools: new Set(["write_note"]),
    });

    // 1. Run until approval suspension on k1, then shut down k1 (simulate restart).
    const k1 = new NangoKernel({ dataDir: dir });
    k1.security.setGrant({ agentId: "worker", allowWrites: false, approvalMode: "auto" });
    const e1 = new BuiltinExecutor();
    e1.registerStrategy(
      createReactStrategy({
        store: k1.store,
        inbox: k1.inbox,
        resolveModel: () => makeModel("before"),
        resolveTools: makeTools,
      }),
    );
    k1.registerExecutor(e1);
    k1.boot();
    const ses = k1.createSession({ activeAgentId: "worker" });
    const task = k1.submitTask({
      sessionId: ses.id,
      title: "Parallel mixed turn",
      goal: "Read and write",
    });
    await k1.waitForIdle();
    expect(k1.store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");
    const pendingId = k1.store.listInteractions({ taskId: task.id, status: "pending" })[0]!.id;
    await k1.shutdown();

    // 2. Restart fresh k2, approve write_note, and inspect exact next model request.
    const k2 = new NangoKernel({ dataDir: dir });
    k2.security.setGrant({ agentId: "worker", allowWrites: false, approvalMode: "auto" });
    const e2 = new BuiltinExecutor();
    e2.registerStrategy(
      createReactStrategy({
        store: k2.store,
        inbox: k2.inbox,
        resolveModel: () => makeModel("after"),
        resolveTools: makeTools,
      }),
    );
    k2.registerExecutor(e2);
    k2.boot();
    try {
      k2.resolveInteraction(pendingId, { approved: true });
      await k2.waitForIdle();
      expect(k2.store.getTaskOrThrow(task.id).status).toBe("completed");

      const assistantMsgs = capturedResumePrompt.filter((m) => {
        const msg = m as { role?: string; content?: Array<{ type?: string; toolName?: string }> };
        if (msg.role !== "assistant") return false;
        if (
          Array.isArray(msg.content) &&
          msg.content.length === 1 &&
          msg.content[0]?.type === "tool-call" &&
          msg.content[0]?.toolName === "read_inbox"
        ) {
          return false;
        }
        return true;
      }) as Array<{
        role: string;
        content: Array<{ type: string; text?: string; toolCallId?: string }>;
      }>;
      expect(assistantMsgs).toHaveLength(1);
      const parts = assistantMsgs[0]!.content;
      expect(parts[0]?.type).toBe("text");
      expect(parts[0]?.text).toContain("Checking both now.");
      const callIds = parts.filter((p) => p.type === "tool-call").map((p) => p.toolCallId);
      expect(callIds).toEqual(["tc_read_a", "tc_write_b"]);

      const toolResults = capturedResumePrompt.flatMap((m) => {
        const msg = m as { role?: string; content?: Array<{ type?: string; toolCallId?: string }> };
        if (msg.role !== "tool" || !Array.isArray(msg.content)) return [];
        return msg.content.filter((p) => p.type === "tool-result");
      });
      expect(toolResults.filter((r) => r.toolCallId === "tc_read_a")).toHaveLength(1);
      expect(toolResults.filter((r) => r.toolCallId === "tc_write_b")).toHaveLength(1);
    } finally {
      await k2.shutdown();
    }

    // 3. Supervisor ask() returns answer as a deferred tool-result correlated to ask's toolCallId.
    const askDir = makeTemp();
    const kAsk = new NangoKernel({ dataDir: askDir });
    let askTurn = 0;
    let askResumePrompt: unknown[] = [];
    const askModel = new MockLanguageModelV4({
      doStream: async (opts) => {
        askTurn++;
        if (askTurn === 1) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: "tc_ask_env",
              toolName: "ask",
              input: JSON.stringify({
                kind: "question",
                title: "Which env?",
                payload: { options: ["staging", "prod"] },
              }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
            },
          ]);
        }
        askResumePrompt = opts.prompt;
        return streamChunks([
          { type: "text-start", id: "a2" },
          { type: "text-delta", id: "a2", delta: "Using staging." },
          { type: "text-end", id: "a2" },
          FINISH_STOP,
        ]);
      },
    });
    const eAsk = new BuiltinExecutor();
    eAsk.registerStrategy(
      createSupervisorStrategy({
        store: kAsk.store,
        inbox: kAsk.inbox,
        resolveModel: () => askModel,
        resolveDelegateTarget: (targetId) => ({
          agentId: targetId,
          executorKind: "builtin",
          strategy: "react",
          approvalMode: null,
          approvalModeSource: null,
        }),
      }),
    );
    kAsk.registerExecutor(eAsk);
    kAsk.boot();
    try {
      const sesAsk = kAsk.createSession({ activeAgentId: "supervisor" });
      const askTask = kAsk.submitTask({
        sessionId: sesAsk.id,
        title: "Ask env",
        goal: "Deploy",
        strategy: "supervisor",
      });
      await kAsk.waitForIdle();
      const askInt = kAsk.store.listInteractions({ taskId: askTask.id, status: "pending" })[0]!;
      expect(askInt.toolCallId).toBe("tc_ask_env");

      kAsk.resolveInteraction(askInt.id, { env: "staging" });
      await kAsk.waitForIdle();

      const askResults = askResumePrompt.flatMap((m) => {
        const msg = m as { role?: string; content?: Array<{ type?: string; toolCallId?: string }> };
        if (msg.role !== "tool" || !Array.isArray(msg.content)) return [];
        return msg.content.filter((p) => p.toolCallId === "tc_ask_env");
      });
      expect(askResults).toHaveLength(1);
      expect(JSON.stringify(askResults[0])).toContain("staging");
      // Must NOT inject as an uncorrelated user message or duplicate inbox notification.
      const leakedUser = askResumePrompt.some(
        (m) =>
          (m as { role?: string; content?: unknown }).role === "user" &&
          (JSON.stringify((m as { content?: unknown }).content).includes("Interaction ") ||
            JSON.stringify((m as { content?: unknown }).content).includes("interaction.resolved")),
      );
      expect(leakedUser).toBe(false);
    } finally {
      await kAsk.shutdown();
    }

    // 4. Token-budget compaction: when lastInputTokens is under window threshold, large char counts
    // do NOT trigger premature char-budget compaction; when over threshold, blobRef is preserved.
    const underTokenBudget = compactMessages(
      [
        { role: "user", content: "Turn 0" },
        { role: "assistant", content: "A".repeat(20_000) },
        { role: "user", content: "Turn 1" },
        { role: "assistant", content: "B".repeat(20_000) },
        { role: "user", content: "Turn 2" },
        { role: "assistant", content: "ok" },
      ],
      { lastInputTokens: 12_000, contextWindowTokens: 128_000, keepRecent: 2 },
    );
    expect(underTokenBudget.compacted).toBe(false);

    const blobPreserved = compactMessages(
      [
        { role: "user", content: "Read big log" },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "tc_big", toolName: "read_file", input: {} }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "tc_big",
              toolName: "read_file",
              output: {
                type: "text",
                value: JSON.stringify({
                  truncated: true,
                  totalChars: 50_000,
                  blobRef: "2026-12/abcdef0123456789",
                  previewHead: "X".repeat(3_500),
                }),
              },
            },
          ],
        },
        { role: "user", content: "Next" },
        { role: "assistant", content: "Done" },
      ],
      { maxChars: 1_000, keepRecent: 2, toolResultMaxChars: 500 },
    );
    expect(blobPreserved.compacted).toBe(true);
    expect(JSON.stringify(blobPreserved.messages)).toContain("2026-12/abcdef0123456789");
    expect(JSON.stringify(blobPreserved.messages)).toContain("read_tool_output");

    const tokenCompacted = compactMessages(
      Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `Turn ${i}`,
      })),
      { lastInputTokens: 100_000, contextWindowTokens: 128_000, keepRecent: 4 },
    );
    expect(tokenCompacted.compacted).toBe(true);
    expect(tokenCompacted.compactedCount).toBe(8);

    const p1 = composePrompt({
      staticParts: ["Base agent prompt", "Skills catalog"],
      turnParts: ['## Active Workspace Context\n{"view":"agents"}'],
    });
    const p2 = composePrompt({
      staticParts: ["Base agent prompt", "Skills catalog"],
      turnParts: ['## Active Workspace Context\n{"view":"kb"}', "## Earlier Context Summary\n..."],
    });
    expect(p1.system).toBe(p2.system);
    expect(p1.turnContext).not.toBe(p2.turnContext);
  });
});
