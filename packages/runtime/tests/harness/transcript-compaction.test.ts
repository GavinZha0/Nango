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
} from "../../src/index.js";
import { reconstructTranscript } from "../../src/harness/transcript.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-transcript-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function streamChunks(chunks: unknown[]): { stream: ReadableStream<never> } {
  return { stream: simulateReadableStream({ chunks: chunks as never[] }) };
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
                kind: "choice",
                question: "Which env?",
                options: [{ label: "staging" }, { label: "prod" }],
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

    // 4. Token-budget & window-derived char-fallback compaction tests:
    // (a) Char fallback derives from contextWindow (128k * 0.75 * 1.5 = 144k chars):
    //     ~100k chars (>=10 msgs) does NOT compact; ~200k chars DOES compact.
    const makeHistory = (count: number, charsPerMsg: number) =>
      Array.from({ length: count }, (_, i) => ({
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `${i}:${"A".repeat(charsPerMsg)}`,
      }));

    const underFallback = compactMessages(makeHistory(10, 10_000), {
      contextWindowTokens: 128_000,
    });
    expect(underFallback.compacted).toBe(false);

    const overFallback = compactMessages(makeHistory(10, 20_000), {
      contextWindowTokens: 128_000,
    });
    expect(overFallback.compacted).toBe(true);

    // (b) Token usage takes precedence over char count: lastInputTokens = 20_000 with ~200k chars -> no compaction.
    const tokenTakesPrecedence = compactMessages(makeHistory(10, 20_000), {
      lastInputTokens: 20_000,
      contextWindowTokens: 128_000,
    });
    expect(tokenTakesPrecedence.compacted).toBe(false);

    // (c) Tier 1 pruning preserves blobRef from BoundedToolOutput JSON shape.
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
                type: "json",
                value: {
                  truncated: true,
                  totalChars: 50_000,
                  blobRef: "2026-12/abcdef0123456789",
                  preview: { head: "X".repeat(3_500), tail: "Y".repeat(500) },
                },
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

  it("carries lastInputTokens across turns via step.messages and avoids re-compacting on turn 2", async () => {
    // Part A: Turn 1 returns inputTokens=20_000 with >32k chars + tail marker on tool result;
    // Turn 2 step 1 restores lastInputTokens=20_000 and does NOT compact.
    const dirA = makeTemp();
    const kA = new NangoKernel({ dataDir: dirA });
    const tailMarker = "__KEEP_TAIL_ON_TURN_2__";
    let turnAStep = 0;
    let turn2Prompt: unknown[] = [];

    const modelA = new MockLanguageModelV4({
      doStream: async (opts) => {
        turnAStep++;
        if (turnAStep === 1) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: "tc_large_1",
              toolName: "read_chunk",
              input: JSON.stringify({ n: 1 }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: {
                inputTokens: { total: 10_000, noCache: 10_000, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 50, text: 50, reasoning: 0 },
              },
            },
          ]);
        }
        if (turnAStep === 2) {
          return streamChunks([
            { type: "text-start", id: "t1_end" },
            { type: "text-delta", id: "t1_end", delta: `Summary: ${"S".repeat(22_000)}` },
            { type: "text-end", id: "t1_end" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 20_000, noCache: 20_000, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 100, text: 100, reasoning: 0 },
              },
            },
          ]);
        }
        turn2Prompt = opts.prompt;
        return streamChunks([
          { type: "text-start", id: "t2" },
          { type: "text-delta", id: "t2", delta: "Turn 2 ok." },
          { type: "text-end", id: "t2" },
          FINISH_STOP,
        ]);
      },
    });

    const execA = new BuiltinExecutor();
    execA.registerStrategy(
      createReactStrategy({
        store: kA.store,
        inbox: kA.inbox,
        resolveModel: () => modelA,
        resolveLimits: () => ({ contextWindowTokens: 128_000 }),
        resolveTools: () => ({
          tools: {
            read_chunk: tool({
              description: "Return large text with tail marker",
              inputSchema: z.object({ n: z.number() }),
              execute: async () => `${"L".repeat(15_000)}${tailMarker}`,
            }),
          },
        }),
      }),
    );
    kA.registerExecutor(execA);
    kA.boot();
    try {
      const sesA = kA.createSession({ activeAgentId: "worker" });
      const t1 = kA.submitTask({ sessionId: sesA.id, title: "T1", goal: "Read chunk" });
      await kA.waitForIdle();

      const t1StepMsgs = kA.store
        .listTaskEvents(t1.id)
        .filter((e) => e.eventType === "step.messages");
      const lastStepPayload = t1StepMsgs[t1StepMsgs.length - 1]?.payload as {
        inputTokens?: number;
      };
      expect(lastStepPayload?.inputTokens).toBe(20_000);

      kA.submitTask({ sessionId: sesA.id, title: "T2", goal: "Follow up" });
      await kA.waitForIdle();

      expect(JSON.stringify(turn2Prompt)).toContain(tailMarker);
      expect(kA.store.getSessionOrThrow(sesA.id).compactionSummary).toBeNull();
    } finally {
      await kA.shutdown();
    }

    // Part B: After compaction triggers in Turn 1 (step 2 sees high inputTokens), the post-compaction
    // step records a small inputTokens; Turn 2 step 1 must NOT immediately re-compact.
    const dirB = makeTemp();
    const kB = new NangoKernel({ dataDir: dirB });
    let stepB = 0;
    const modelB = new MockLanguageModelV4({
      doStream: async () => {
        stepB++;
        // Generate enough tool steps so messages.length > DEFAULT_KEEP_RECENT (8).
        if (stepB <= 5) {
          const highTokens = stepB === 5 ? 100_000 : 10_000;
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: `tc_b_${stepB}`,
              toolName: "ping",
              input: JSON.stringify({ step: stepB }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: {
                inputTokens: {
                  total: highTokens,
                  noCache: highTokens,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: { total: 20, text: 20, reasoning: 0 },
              },
            },
          ]);
        }
        if (stepB === 6) {
          // Step 6 runs AFTER compaction triggered in prepareStep -> returns small post-compaction usage.
          return streamChunks([
            { type: "text-start", id: "b6" },
            { type: "text-delta", id: "b6", delta: "Turn 1 done after compaction." },
            { type: "text-end", id: "b6" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 12_000, noCache: 12_000, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 20, text: 20, reasoning: 0 },
              },
            },
          ]);
        }
        return streamChunks([
          { type: "text-start", id: "b7" },
          { type: "text-delta", id: "b7", delta: "Turn 2 clean." },
          { type: "text-end", id: "b7" },
          FINISH_STOP,
        ]);
      },
    });

    const execB = new BuiltinExecutor();
    execB.registerStrategy(
      createReactStrategy({
        store: kB.store,
        inbox: kB.inbox,
        resolveModel: () => modelB,
        resolveLimits: () => ({ contextWindowTokens: 128_000 }),
        resolveTools: () => ({
          tools: {
            ping: tool({
              description: "Ping",
              inputSchema: z.object({ step: z.number() }),
              execute: async ({ step }) => ({ pong: step }),
            }),
          },
        }),
      }),
    );
    kB.registerExecutor(execB);
    kB.boot();
    try {
      const sesB = kB.createSession({ activeAgentId: "worker" });
      kB.submitTask({ sessionId: sesB.id, title: "T1 compact", goal: "Run 5 pings" });
      await kB.waitForIdle();
      const summaryAfterT1 = kB.store.getSessionOrThrow(sesB.id).compactionSummary;
      const watermarkAfterT1 = kB.store.getSessionOrThrow(sesB.id).compactedBeforeEventId;
      expect(summaryAfterT1).toBeTruthy();

      kB.submitTask({ sessionId: sesB.id, title: "T2 no recompact", goal: "Continue" });
      await kB.waitForIdle();
      // Compaction summary & watermark must remain unchanged on Turn 2 (no immediate re-compaction).
      expect(kB.store.getSessionOrThrow(sesB.id).compactionSummary).toBe(summaryAfterT1);
      expect(kB.store.getSessionOrThrow(sesB.id).compactedBeforeEventId).toBe(watermarkAfterT1);
    } finally {
      await kB.shutdown();
    }
  });

  it("resets stale inputTokens on 0-usage steps, adds delta char estimate, and aligns compaction watermark to event boundaries (P2-2, P2-3)", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    try {
      const ses = kernel.createSession({ activeAgentId: "worker" });
      const task = kernel.store.createTask({
        sessionId: ses.id,
        title: "Transcript test",
        goal: "Check usage",
        status: "running",
      });
      const run = kernel.store.createRun({
        taskId: task.id,
        executorKind: "builtin",
        agentId: "worker",
      });

      kernel.store.appendRunEvent(run.id, 0, "text.message", { role: "user", text: "Turn 1" });
      kernel.store.appendRunEvent(run.id, 1, "step.messages", {
        inputTokens: 20_000,
        messages: [{ role: "assistant", content: "Step 1 reply" }],
      });
      // Later step has inputTokens = 0 -> must reset lastInputTokens to 0 (no stale 20_000).
      kernel.store.appendRunEvent(run.id, 2, "step.messages", {
        inputTokens: 0,
        messages: [{ role: "assistant", content: "Step 2 reply" }],
      });

      const dummyCtx = {
        sessionId: ses.id,
        userId: ses.userId,
        task,
        run,
        agentId: "worker",
        workingDir: null,
        unattended: false,
        resumeFromSleep: false,
        wakeEvent: null,
        resumeInteractions: [],
        primitives: {} as never,
        security: kernel.security,
        emit: () => {},
        setExternalRef: () => {},
      };

      const recZero = reconstructTranscript(kernel.store, dummyCtx);
      expect(recZero.lastInputTokens).toBe(0);
      expect(recZero.lastMeasuredMessageCount).toBe(0);

      // P2-2: 20k previous inputTokens + 30k chars added after measuredMessageCount on 32k window -> compacts.
      const msgs = [
        ...Array.from({ length: 10 }, (_, i) => ({
          role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
          content: `msg-${i}`,
        })),
        { role: "user" as const, content: "L".repeat(30_000) },
      ];
      const deltaCompact = compactMessages(msgs, {
        lastInputTokens: 20_000,
        measuredMessageCount: 10,
        contextWindowTokens: 32_000,
      });
      expect(deltaCompact.compacted).toBe(true);
      expect(deltaCompact.compactedCount).toBeGreaterThan(0);

      // Without the delta (measuredMessageCount covers all messages), 20k < 24k (32k * 0.75) -> no compaction.
      const noDeltaCompact = compactMessages(msgs, {
        lastInputTokens: 20_000,
        measuredMessageCount: msgs.length,
        contextWindowTokens: 32_000,
      });
      expect(noDeltaCompact.compacted).toBe(false);

      // P2-3: Split falling inside a multi-message event shifts backward to the start of that event.
      // 10 messages total, keepRecent = 4 -> raw splitIdx = 6.
      // Messages 5 and 6 share event "evt_multi", so splitIdx must shift back to 5.
      const multiMsgs = Array.from({ length: 10 }, (_, i) => ({
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `m-${i}`,
      }));
      const eventIds = [
        "evt_0",
        "evt_1",
        "evt_2",
        "evt_3",
        "evt_4",
        "evt_multi",
        "evt_multi",
        "evt_7",
        "evt_8",
        "evt_9",
      ];
      const aligned = compactMessages(multiMsgs, {
        keepRecent: 4,
        lastInputTokens: 100_000,
        contextWindowTokens: 128_000,
        eventIds,
      });
      expect(aligned.compacted).toBe(true);
      expect(aligned.compactedCount).toBe(5);
      // Last compacted event is evt_4 (not evt_multi), so both messages of evt_multi stay in recent.
      expect(eventIds[aligned.compactedCount - 1]).toBe("evt_4");
      expect(aligned.messages.slice(1).map((m) => m.content)).toEqual([
        "m-5",
        "m-6",
        "m-7",
        "m-8",
        "m-9",
      ]);
    } finally {
      await kernel.shutdown();
    }
  });
});
