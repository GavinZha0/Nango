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
  OutputReaderToolProvider,
  ToolInvoker,
  createReactStrategy,
  sanitizeExternalOutput,
} from "../../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-invoker-"));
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

describe("ToolInvoker, approval overrides, secret redaction, and read_tool_output", () => {
  it("enforces task-bound chat approval override without leaking to schedules and redacts streamed secrets", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    kernel.security.setGrant({ agentId: "worker", allowWrites: false, approvalMode: "auto" });

    const secret = "sk-live-secret-token-987654";
    let callIdx = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        callIdx++;
        if (callIdx === 1 || callIdx === 3) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: `tc_w_${callIdx}`,
              toolName: "write_note",
              input: JSON.stringify({ text: "ok" }),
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
        return streamChunks([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: `Echoed ${secret}` },
          { type: "text-end", id: "t1" },
          FINISH_STOP,
        ]);
      },
    });

    const deltas: string[] = [];
    kernel.on("event", (ev: { type: string; payload: unknown }) => {
      if (ev.type === "text.delta") {
        deltas.push(String((ev.payload as { delta?: string }).delta ?? ""));
      }
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
        redactText: (t) => t.replaceAll(secret, "[REDACTED]"),
        resolveTools: () => ({
          tools: {
            write_note: tool({
              description: "Write a note",
              inputSchema: z.object({ text: z.string() }),
              execute: async () => ({ ok: true }),
            }),
          },
          writeTools: new Set(["write_note"]),
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    try {
      const ses = kernel.createSession({ activeAgentId: "worker" });
      // Interactive task with chat override 'never' runs write without suspending and writes audit event.
      const interactive = kernel.submitTask({
        sessionId: ses.id,
        title: "Interactive override",
        goal: "Write note",
        unattended: false,
        approvalMode: "never",
        approvalModeSource: "chat_override",
      });
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(interactive.id).status).toBe("completed");
      expect(kernel.store.getTaskOrThrow(interactive.id).approvalMode).toBe("never");
      expect(
        kernel.store
          .listTaskEvents(interactive.id)
          .some((e) => e.eventType === "policy.approval_mode"),
      ).toBe(true);

      // Streamed text.delta and persisted text.message must redact the secret.
      expect(deltas.join("")).not.toContain(secret);
      expect(deltas.join("")).toContain("[REDACTED]");
      const assistantMsg = kernel.store
        .listTaskEvents(interactive.id)
        .find(
          (e) =>
            e.eventType === "text.message" && (e.payload as { role?: string }).role === "assistant",
        );
      expect(String((assistantMsg?.payload as { text?: string })?.text)).not.toContain(secret);
      expect(String((assistantMsg?.payload as { text?: string })?.text)).toContain("[REDACTED]");

      // Unattended task on the same session/agent NEVER inherits chat_override -> must suspend for approval.
      const scheduled = kernel.submitTask({
        sessionId: ses.id,
        title: "Scheduled write",
        goal: "Write note",
        unattended: true,
        approvalMode: "never",
        approvalModeSource: "chat_override",
      });
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(scheduled.id).approvalMode).toBeNull();
      expect(kernel.store.getTaskOrThrow(scheduled.id).status).toBe("waiting_interaction");
    } finally {
      await kernel.shutdown();
    }
  });

  it("rechecks policy on HITL approval resume, redacts thrown tool errors, and bounds large outputs with owner-checked read_tool_output", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    kernel.security.setGrant({ agentId: "worker", allowWrites: false, approvalMode: "auto" });

    const secret = "sk-tool-error-secret-424242";
    const invoker = new ToolInvoker({
      security: kernel.security,
      blobs: kernel.blobs,
      sanitizeOutput: (_name, out) => sanitizeExternalOutput(out, [secret]),
    });

    let writeExecutedCount = 0;
    let modelTurn = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        modelTurn++;
        if (modelTurn === 1) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: "tc_wait_deny",
              toolName: "write_note",
              input: JSON.stringify({ text: "x" }),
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
        if (modelTurn === 2) {
          return streamChunks([
            { type: "text-start", id: "t2" },
            { type: "text-delta", id: "t2", delta: "Denied after policy update." },
            { type: "text-end", id: "t2" },
            FINISH_STOP,
          ]);
        }
        if (modelTurn === 3) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: "tc_big_out",
              toolName: "read_big",
              input: JSON.stringify({}),
            },
            {
              type: "tool-call",
              toolCallId: "tc_err_secret",
              toolName: "fail_secret",
              input: JSON.stringify({}),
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
        return streamChunks([
          { type: "text-start", id: "t4" },
          { type: "text-delta", id: "t4", delta: "Done." },
          { type: "text-end", id: "t4" },
          FINISH_STOP,
        ]);
      },
    });

    const tailMarker = "__END_OF_50KB_OUTPUT__";
    const bigText = `${"A".repeat(48_000)}${tailMarker}`;

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        invoker,
        resolveModel: () => model,
        resolveTools: () => ({
          tools: {
            write_note: tool({
              description: "Write a note",
              inputSchema: z.object({ text: z.string() }),
              execute: async () => {
                writeExecutedCount++;
                return { written: true };
              },
            }),
            read_big: tool({
              description: "Return 50KB output",
              inputSchema: z.object({}),
              execute: async () => ({ text: bigText }),
            }),
            fail_secret: tool({
              description: "Throw error containing secret",
              inputSchema: z.object({}),
              execute: async (): Promise<unknown> => {
                throw new Error(`Upstream failed with ${secret}`);
              },
            }),
          },
          writeTools: new Set(["write_note"]),
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    try {
      const ses = kernel.createSession({ userId: "alice", activeAgentId: "worker" });

      // 1. Policy changes while waiting for HITL approval -> approved resume MUST recheck and deny!
      const t1 = kernel.submitTask({
        sessionId: ses.id,
        title: "Wait then deny",
        goal: "Write note",
      });
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(t1.id).status).toBe("waiting_interaction");

      kernel.security.addRule({
        toolPattern: /^write_note$/,
        action: "deny",
        reason: "Locked by admin during wait",
      });
      const pending = kernel.store.listInteractions({ taskId: t1.id, status: "pending" })[0]!;
      kernel.resolveInteraction(pending.id, { approved: true });
      await kernel.waitForIdle();

      expect(writeExecutedCount).toBe(0);
      expect(kernel.store.listTaskEvents(t1.id).some((e) => e.eventType === "policy.denied")).toBe(
        true,
      );

      // 2. Large output bounded at production time + error secret redacted + owner-checked read_tool_output.
      const t2 = kernel.submitTask({
        sessionId: ses.id,
        title: "Big output & error redaction",
        goal: "Read big and fail",
      });
      await kernel.waitForIdle();

      const t2Events = kernel.store.listTaskEvents(t2.id);
      const bigResEvt = t2Events.find(
        (e) =>
          e.eventType === "tool.result" &&
          (e.payload as { toolCallId?: string }).toolCallId === "tc_big_out",
      );
      const bounded = (
        bigResEvt?.payload as {
          result?: {
            truncated?: boolean;
            blobRef?: string;
            preview?: { head?: string; tail?: string };
          };
        }
      )?.result;
      expect(bounded?.truncated).toBe(true);
      expect(bounded?.preview?.tail).toContain(tailMarker);
      expect(bounded?.blobRef).toMatch(/^\d{4}-\d{2}\/[a-f0-9]{64}$/);

      const errResEvt = t2Events.find(
        (e) =>
          e.eventType === "tool.result" &&
          (e.payload as { toolCallId?: string }).toolCallId === "tc_err_secret",
      );
      expect(JSON.stringify(errResEvt?.payload)).not.toContain(secret);
      expect(JSON.stringify(errResEvt?.payload)).toContain("[REDACTED]");

      // Owner-checked read_tool_output: alice can page full content; bob and forged paths are rejected.
      const reader = new OutputReaderToolProvider({ store: kernel.store, blobs: kernel.blobs });
      const page = (await reader.invoke(
        "read_tool_output",
        { ref: bounded!.blobRef, offset: 47_990, limit: 100 },
        {
          sessionId: ses.id,
          userId: "alice",
          taskId: t2.id,
          runId: "r",
          agentId: "worker",
          workingDir: null,
          unattended: false,
          signal: new AbortController().signal,
        },
      )) as { content: string; hasMore: boolean };
      expect(page.content).toContain(tailMarker);
      expect(page.hasMore).toBe(false);

      await expect(
        reader.invoke(
          "read_tool_output",
          { ref: bounded!.blobRef },
          {
            sessionId: "other",
            userId: "bob",
            taskId: "t",
            runId: "r",
            agentId: "worker",
            workingDir: null,
            unattended: false,
            signal: new AbortController().signal,
          },
        ),
      ).rejects.toThrow(/not accessible/i);

      await expect(
        reader.invoke(
          "read_tool_output",
          { ref: "../../etc/passwd" },
          {
            sessionId: ses.id,
            userId: "alice",
            taskId: t2.id,
            runId: "r",
            agentId: "worker",
            workingDir: null,
            unattended: false,
            signal: new AbortController().signal,
          },
        ),
      ).rejects.toThrow(/Invalid tool output reference/i);
    } finally {
      await kernel.shutdown();
    }
  });
});
