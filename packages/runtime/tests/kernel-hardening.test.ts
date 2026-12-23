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
  CredentialVault,
  TurnQueue,
  createPlanExecuteStrategy,
  createReactStrategy,
  createSupervisorStrategy,
  resolveLanguageModel,
} from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-harden-"));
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

describe("Kernel & Runtime hardening (multi-turn, multi-approval, follow-up, fast model)", () => {
  it("preserves multi-turn session history, injects session summary, and auto-runs follow-up queue", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const turns = new TurnQueue();
    const seenPrompts: string[] = [];
    const seenSystems: string[] = [];

    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const serialized = JSON.stringify(prompt);
        seenPrompts.push(serialized);
        const sys = prompt.find((m) => m.role === "system");
        seenSystems.push(typeof sys?.content === "string" ? sys.content : "");
        const reply = serialized.includes("What is my name")
          ? "Your name is Alice."
          : serialized.includes("Follow-up turn")
            ? "FOLLOWUP_DONE"
            : "Nice to meet you, Alice!";
        return streamChunks([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: reply },
          { type: "text-end", id: "t1" },
          FINISH_STOP,
        ]);
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        turns,
        resolveModel: () => model,
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    // Wire session.idle -> Follow-up auto-dispatch (same contract as RuntimeGateway).
    kernel.on("session.idle", (sessionId: string) => {
      const next = turns.shiftFollowUp(sessionId);
      if (next) kernel.submitTask({ sessionId, title: next.text, goal: next.text });
    });

    const ses = kernel.createSession();
    kernel.store.updateSession(ses.id, { summary: "Handed off from planner" });

    // Enqueue a follow-up while Turn 1 is submitted.
    turns.enqueueFollowUp(ses.id, {
      id: "flw_1",
      text: "Follow-up turn: confirm ready",
      createdAt: new Date().toISOString(),
    });
    kernel.submitTask({ sessionId: ses.id, title: "Turn 1", goal: "My name is Alice" });
    await kernel.waitForIdle();

    // Turn 2 (auto-dispatched follow-up) and Turn 3 must see Turn 1 and session.summary.
    const t3 = kernel.submitTask({ sessionId: ses.id, title: "Turn 3", goal: "What is my name?" });
    await kernel.waitForIdle();

    expect(seenSystems[0]).toContain("Handed off from planner");
    expect(seenPrompts[1]).toContain("My name is Alice");
    expect(seenPrompts[2]).toContain("FOLLOWUP_DONE");
    expect(kernel.store.getTaskOrThrow(t3.id).outcomeSummary).toBe("Your name is Alice.");

    await kernel.shutdown();
  });

  it("suspends multiple parallel write tool calls in one step and enforces fail-closed approval", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const turns = new TurnQueue();
    const executedFiles: string[] = [];

    kernel.security.setGrant({
      agentId: "supervisor",
      allowWrites: false,
      approvalMode: "auto",
    });

    let callNo = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        callNo++;
        if (callNo === 1) {
          return streamChunks([
            {
              type: "tool-call",
              toolCallId: "tc_1",
              toolName: "write_note",
              input: JSON.stringify({ file: "a.md" }),
            },
            {
              type: "tool-call",
              toolCallId: "tc_2",
              toolName: "write_note",
              input: JSON.stringify({ file: "b.md" }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: FINISH_STOP.usage,
            },
          ]);
        }
        return streamChunks([
          { type: "text-start", id: "t2" },
          { type: "text-delta", id: "t2", delta: "MULTI_APPROVAL_DONE" },
          { type: "text-end", id: "t2" },
          FINISH_STOP,
        ]);
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        turns,
        resolveModel: () => model,
        resolveTools: () => ({
          tools: {
            write_note: tool({
              description: "Write a note",
              inputSchema: z.object({ file: z.string() }),
              execute: async ({ file }) => {
                executedFiles.push(file);
                return { written: file };
              },
            }),
          },
          writeTools: new Set(["write_note"]),
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession();
    const task = kernel.submitTask({
      sessionId: ses.id,
      title: "Parallel writes",
      goal: "Write a.md and b.md",
    });
    await kernel.waitForIdle();

    const pending = kernel.store.listInteractions({ taskId: task.id, status: "pending" });
    expect(pending).toHaveLength(2);
    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");

    // Resolve first with malformed empty decision -> must NOT resume yet and must fail-closed (deny).
    kernel.resolveInteraction(pending[0]!.id, {});
    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");

    // Resolve second with explicit approval -> now task resumes, executes ONLY b.md.
    kernel.resolveInteraction(pending[1]!.id, { approved: true });
    await kernel.waitForIdle();

    expect(executedFiles).toEqual(["b.md"]);
    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("completed");
    expect(kernel.store.getTaskOrThrow(task.id).outcomeSummary).toBe("MULTI_APPROVAL_DONE");

    await kernel.shutdown();
  });

  it("requires explicit agent credential + model and falls back to echo when unset", () => {
    const dir = makeTemp();
    const vault = new CredentialVault(join(dir, "data"));

    const cred = vault.create({
      name: "Ollama Local",
      serviceType: "llm",
      authType: "none",
      provider: "ollama",
      payload: {},
    });

    // Missing model falls back to echo even if credential exists.
    const echo = resolveLanguageModel({
      agent: {
        id: "a1",
        name: "A1",
        role: "specialist",
        credentialId: cred.name,
        strategy: "react",
        temperature: 0.3,
        maxSteps: 30,
        allowWrites: false,
        approvalMode: "auto",
        mcpServers: [],
        skills: [],
        systemPrompt: "",
        sourcePath: "",
      },
      vault,
    });
    expect(echo).toBeDefined();

    const real = resolveLanguageModel({
      agent: {
        id: "a1",
        name: "A1",
        role: "specialist",
        credentialId: cred.name,
        model: "qwen2.5:7b",
        strategy: "react",
        temperature: 0.3,
        maxSteps: 30,
        allowWrites: false,
        approvalMode: "auto",
        mcpServers: [],
        skills: [],
        systemPrompt: "",
        sourcePath: "",
      },
      vault,
    });
    expect(typeof real === "object" && "modelId" in real ? real.modelId : "").toBe("qwen2.5:7b");
  });

  it("stops supervisor streamText immediately after ask() and skips sibling tools", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const turns = new TurnQueue();
    let llmCalls = 0;
    let siblingExecuted = false;

    const model = new MockLanguageModelV4({
      doStream: async () => {
        llmCalls++;
        return streamChunks([
          {
            type: "tool-call",
            toolCallId: "tc_ask",
            toolName: "ask",
            input: JSON.stringify({ kind: "question", title: "Need input", payload: {} }),
          },
          {
            type: "tool-call",
            toolCallId: "tc_after",
            toolName: "sibling_read",
            input: JSON.stringify({}),
          },
          {
            type: "finish",
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: FINISH_STOP.usage,
          },
        ]);
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createSupervisorStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        turns,
        resolveModel: () => model,
        resolveTools: () => ({
          tools: {
            sibling_read: tool({
              description: "Should not run after ask()",
              inputSchema: z.object({}),
              execute: async () => {
                siblingExecuted = true;
                return { ok: true };
              },
            }),
          },
        }),
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession();
    const task = kernel.submitTask({
      sessionId: ses.id,
      title: "Supervisor ask",
      goal: "Ask user",
      strategy: "supervisor",
    });
    await kernel.waitForIdle();

    expect(llmCalls).toBe(1);
    expect(siblingExecuted).toBe(false);
    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");
    await kernel.shutdown();
  });

  it("resumes Plan-Execute in synthesis phase after crash even when join inbox item is no longer unread", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const turns = new TurnQueue();
    const seenSystems: string[] = [];

    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const sys = prompt.find((m) => m.role === "system");
        seenSystems.push(typeof sys?.content === "string" ? sys.content : "");
        return streamChunks([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "SYNTHESIS_RETRY_OK" },
          { type: "text-end", id: "t1" },
          FINISH_STOP,
        ]);
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createPlanExecuteStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        turns,
        resolveModel: () => model,
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    const ses = kernel.createSession();
    const parent = kernel.store.createTask({
      sessionId: ses.id,
      title: "Plan Parent",
      goal: "Analyze",
      strategy: "plan_execute",
      status: "failed",
      error: "process_crashed",
    });
    kernel.store.updateTask(parent.id, {
      plan: [{ id: "s1", title: "Step 1", status: "running" }],
    });
    kernel.store.createTask({
      sessionId: ses.id,
      parentTaskId: parent.id,
      title: "Child 1",
      goal: "Do step 1",
      status: "completed",
    });
    // Simulate join_group.completed already drained to 'injected' before crash.
    const { record } = kernel.store.enqueueInbox({
      sessionId: ses.id,
      source: "task_result",
      eventType: "join_group.completed",
      dedupeKey: "grp_retry_done",
      payload: { joinGroupId: "grp_retry" },
    });
    kernel.store.markInboxStatus([record.id], "injected");

    kernel.retryTask(parent.id);
    await kernel.waitForIdle();

    expect(seenSystems[0]).toContain("Synthesize");
    expect(kernel.store.getTaskOrThrow(parent.id).status).toBe("completed");
    expect(kernel.store.getTaskOrThrow(parent.id).outcomeSummary).toBe("SYNTHESIS_RETRY_OK");
    await kernel.shutdown();
  });
});
