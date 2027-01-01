import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { A2aExecutor } from "@nango/domain-executors";
import { NangoKernel } from "@nango/kernel";
import type { CanonicalEvent, RunContext } from "@nango/shared";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import {
  BuiltinExecutor,
  buildHumanInteractionTools,
  createReactStrategy,
} from "../../src/index.js";
import { handleGatewayWsMessage, type WsHandlerHost } from "../../src/gateway/ws-handler.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-t5-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("T5 Human Interaction (ask choice/question, suggest_replies, answer-by-chat, A2A choice)", () => {
  it("mounts ask and suggest_replies per attendance and deliveryMode rules", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    try {
      const ses = kernel.createSession({ activeAgentId: "assistant" });
      const makeCtx = (overrides: {
        unattended: boolean;
        parentTaskId?: string | null;
        deliveryMode?: "notify" | "join_all";
      }): RunContext => {
        const task = kernel.store.createTask({
          sessionId: ses.id,
          parentTaskId: overrides.parentTaskId ?? null,
          deliveryMode: overrides.deliveryMode ?? "notify",
          unattended: overrides.unattended,
          title: "Test",
          goal: "Test",
        });
        const run = kernel.store.createRun({
          taskId: task.id,
          executorKind: "builtin",
          agentId: "assistant",
        });
        return {
          sessionId: ses.id,
          userId: "local",
          task,
          run,
          agentId: "assistant",
          workingDir: null,
          unattended: overrides.unattended,
          resumeFromSleep: false,
          resumeInteractions: [],
          security: kernel.security,
          emit: () => {},
          primitives: {} as never,
        };
      };

      const parentTask = kernel.store.createTask({
        sessionId: ses.id,
        title: "Parent",
        goal: "Parent",
      });

      const attended = buildHumanInteractionTools(makeCtx({ unattended: false }), kernel.store);
      expect(Object.keys(attended).sort()).toEqual(["ask", "suggest_replies"]);

      const unattendedTop = buildHumanInteractionTools(makeCtx({ unattended: true }), kernel.store);
      expect(Object.keys(unattendedTop)).toEqual([]);

      const syncChild = buildHumanInteractionTools(
        makeCtx({ unattended: true, parentTaskId: parentTask.id, deliveryMode: "join_all" }),
        kernel.store,
      );
      expect(Object.keys(syncChild)).toEqual([]);

      const asyncChild = buildHumanInteractionTools(
        makeCtx({ unattended: true, parentTaskId: parentTask.id, deliveryMode: "notify" }),
        kernel.store,
      );
      expect(Object.keys(asyncChild)).toEqual(["ask"]);
    } finally {
      await kernel.shutdown();
    }
  });

  it("supports react ask(choice) + answer-by-chat resolution and non-suspending suggest_replies", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const emittedEvents: CanonicalEvent[] = [];
    kernel.on("event", (ev: CanonicalEvent) => emittedEvents.push(ev));

    let step = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        step++;
        if (step === 1) {
          // Step 1: ask(kind='choice') suspends the react task
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "tc_ask_1",
                  toolName: "ask",
                  input: JSON.stringify({
                    kind: "choice",
                    question: "Which environment should I deploy to?",
                    options: [
                      { label: "Staging", value: "staging" },
                      { label: "Production", value: "prod" },
                    ],
                    allowOther: true,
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
              ],
            }),
          };
        }
        if (step === 2) {
          // Step 2 (resumed after answer-by-chat): call suggest_replies and finish without suspending
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "tc_sugg_1",
                  toolName: "suggest_replies",
                  input: JSON.stringify({
                    options: [{ label: "Check logs" }, { label: "Rollback" }],
                  }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: {
                    inputTokens: { total: 15, noCache: 15, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 5, text: 5, reasoning: 0 },
                  },
                },
              ],
            }),
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "Deployed to staging!" },
              { type: "text-end", id: "t1" },
              {
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
              },
            ],
          }),
        };
      },
    });

    const exec = new BuiltinExecutor();
    exec.registerStrategy(
      createReactStrategy({
        store: kernel.store,
        inbox: kernel.inbox,
        resolveModel: () => model,
      }),
    );
    kernel.registerExecutor(exec);
    kernel.boot();

    try {
      const ses = kernel.createSession({ activeAgentId: "assistant" });
      const task = kernel.submitTask({
        sessionId: ses.id,
        title: "Deploy app",
        goal: "Deploy the app",
        strategy: "react",
        clientRequestId: "creq_original_task",
      });
      await kernel.waitForIdle();

      expect(kernel.store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");
      const pending = kernel.store.listInteractions({ taskId: task.id, status: "pending" });
      expect(pending).toHaveLength(1);
      expect(pending[0]!.kind).toBe("choice");

      const acks: unknown[] = [];
      const host: WsHandlerHost = {
        kernel,
        workspace: {
          getSnapshot: () => ({
            agents: new Map([
              [
                "assistant",
                {
                  id: "assistant",
                  name: "Assistant",
                  strategy: "react",
                  approvalMode: "auto",
                },
              ],
            ]),
          }),
        } as never,
        getExternalAgents: () => [],
        getSocketUser: () => "local",
        send: (_ws, payload) => acks.push(payload),
        bindSessionToSocket: () => {},
        setSessionContext: () => {},
        resolveValidatedWorkingDir: () => undefined,
        resolvePendingClientTool: () => {},
      };

      // Scenario A: retrying the original task's clientRequestId while a question is pending
      // deduplicates to the original task and must NOT answer the pending interaction.
      handleGatewayWsMessage(
        host,
        {} as never,
        JSON.stringify({
          type: "run.start",
          requestId: "req_dup_task",
          clientRequestId: "creq_original_task",
          sessionId: ses.id,
          goal: "Deploy the app",
        }),
      );
      expect(kernel.store.listInteractions({ taskId: task.id, status: "pending" })).toHaveLength(1);
      expect(acks[0]).toMatchObject({
        type: "rpc.ack",
        requestId: "req_dup_task",
        ok: true,
        data: { task: { id: task.id } },
      });

      // Explicit answer-by-chat with answersInteractionId resolves the pending interaction without creating a second task.
      handleGatewayWsMessage(
        host,
        {} as never,
        JSON.stringify({
          type: "run.start",
          requestId: "req_1",
          clientRequestId: "creq_answer_1",
          answersInteractionId: pending[0]!.id,
          sessionId: ses.id,
          goal: "staging please",
        }),
      );

      expect(kernel.store.listTasks({ sessionId: ses.id })).toHaveLength(1);
      expect(acks[1]).toMatchObject({
        type: "rpc.ack",
        requestId: "req_1",
        ok: true,
        data: {
          answeredInteraction: {
            id: pending[0]!.id,
            decision: { approved: true, answeredBy: "chat", text: "staging please" },
          },
        },
      });

      // Scenario B: retrying the answer request with the same clientRequestId after resolution
      // returns the original answeredInteraction and must NOT spawn a new task.
      handleGatewayWsMessage(
        host,
        {} as never,
        JSON.stringify({
          type: "run.start",
          requestId: "req_dup_answer",
          clientRequestId: "creq_answer_1",
          answersInteractionId: pending[0]!.id,
          sessionId: ses.id,
          goal: "staging please",
        }),
      );
      expect(kernel.store.listTasks({ sessionId: ses.id })).toHaveLength(1);
      expect(acks[2]).toMatchObject({
        type: "rpc.ack",
        requestId: "req_dup_answer",
        ok: true,
        data: { answeredInteraction: { id: pending[0]!.id } },
      });

      // P1-1: run.start without approvalMode preserves approvalModeSource: "agent".
      handleGatewayWsMessage(
        host,
        {} as never,
        JSON.stringify({
          type: "run.start",
          requestId: "req_agent_default",
          sessionId: ses.id,
          goal: "Normal follow-up",
        }),
      );
      const createdTask = kernel.store
        .listTasks({ sessionId: ses.id })
        .find((t) => t.goal === "Normal follow-up");
      expect(createdTask?.approvalModeSource).toBe("agent");

      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(task.id).status).toBe("completed");
      expect(emittedEvents.some((e) => e.type === "ui.suggestions")).toBe(true);
      expect(
        emittedEvents.some(
          (e) =>
            e.type === "interaction.resolved" &&
            (e.payload.decision as { answeredBy?: string } | null)?.answeredBy === "chat",
        ),
      ).toBe(true);
    } finally {
      await kernel.shutdown();
    }
  });

  it("maps A2A input-required with options to a choice interaction", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const asked: Array<{ kind: string; payload: unknown }> = [];

    const a2a = new A2aExecutor({
      getEndpoint: () => ({
        id: "remote-1",
        name: "Remote 1",
        kind: "a2a",
        urlTemplate: "https://agent.example.test/a2a",
        enabled: true,
        syncTimeoutSec: 10,
        agentIds: [],
        sendFullHistory: false,
      }),
      getDiscoveredAgent: () => ({
        key: "ext:remote-1:helper",
        id: "helper",
        endpointId: "remote-1",
        endpointName: "Remote 1",
        remoteAgentId: "helper",
        name: "Helper",
        kind: "a2a",
        executorKind: "a2a",
        endpoint: "https://agent.example.test/a2a",
        capabilities: { streaming: false, asyncTasks: false, hitl: true, resume: false },
      }),
      resolveHeaders: async () => ({}),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "1",
            result: {
              id: "rem_1",
              status: {
                state: "input-required",
                message: {
                  parts: [
                    { kind: "text", text: "Select target region" },
                    { kind: "data", data: { options: ["us-east", "eu-west"] } },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });

    try {
      const ses = kernel.createSession({ activeAgentId: "ext:remote-1:helper" });
      const task = kernel.store.createTask({
        sessionId: ses.id,
        title: "Remote deploy",
        goal: "Deploy",
        executorKind: "a2a",
        agentId: "ext:remote-1:helper",
      });
      const run = kernel.store.createRun({
        taskId: task.id,
        executorKind: "a2a",
        agentId: "ext:remote-1:helper",
      });
      const iter = a2a.start(
        {
          sessionId: ses.id,
          userId: "local",
          task,
          run,
          agentId: "ext:remote-1:helper",
          workingDir: null,
          unattended: false,
          resumeFromSleep: false,
          resumeInteractions: [],
          security: kernel.security,
          emit: () => {},
          primitives: {
            ask: async (spec: { kind: string; payload: unknown }) => {
              asked.push({ kind: spec.kind, payload: spec.payload });
              return { interactionId: "int_1" };
            },
          } as never,
        },
        new AbortController().signal,
      );
      const drained: CanonicalEvent[] = [];
      for await (const ev of iter) {
        drained.push(ev);
      }
      expect(drained.length).toBeGreaterThan(0);
      expect(asked).toHaveLength(1);
      expect(asked[0]!.kind).toBe("choice");
      expect(asked[0]!.payload).toMatchObject({
        question: "Select target region",
        options: [{ label: "us-east" }, { label: "eu-west" }],
        allowOther: true,
      });
    } finally {
      await kernel.shutdown();
    }
  });
});
