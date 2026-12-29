import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalAgentHub } from "@nango/domain-executors";
import { BlobStore, KernelStore, NangoKernel, openKernelDb } from "@nango/kernel";
import type { ExternalEndpointConfig } from "@nango/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncJobPoller, ProactiveRuleEngine } from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-poller-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const A2A_ENDPOINTS: ExternalEndpointConfig[] = [
  {
    id: "remote-a2a",
    kind: "a2a",
    enabled: true,
    urlTemplate: "http://127.0.0.1:7779/a2a/agents/{agentId}",
    agentIds: ["researcher"],
    syncTimeoutSec: 30,
    sendFullHistory: true,
  },
];

function createWiredKernel(dataDir: string, fetchImpl: typeof fetch) {
  const hubRef: { current: ExternalAgentHub | null } = { current: null };
  const kernel = new NangoKernel({
    dataDir,
    resolveExecutorKind: (id) => hubRef.current?.resolveExecutorKind(id) ?? null,
  });
  const hub = new ExternalAgentHub({
    getEndpoints: () => A2A_ENDPOINTS,
    resolveHeaders: async () => ({}),
    getLastExternalRef: (taskId) => kernel.store.getLastRunExternalRef(taskId) ?? null,
    getLastSessionExternalRef: (sid, aid) =>
      kernel.store.getLastSessionExternalRef(sid, aid) ?? null,
    fetchImpl,
  });
  hubRef.current = hub;
  for (const exec of hub.getExecutors()) kernel.registerExecutor(exec);

  const poller = new AsyncJobPoller({ kernel, minBackoffMs: 10, maxBackoffMs: 50 });
  poller.register("a2a", async (task, _meta, signal) => {
    const ref = kernel.store.getLastRunExternalRef(task.id);
    if (!ref?.remoteTaskId) return { state: "failed" };
    const res = await hub.a2a.pollTask(ref, signal);
    return { state: res.state, eventType: "a2a.task.updated", payload: res };
  });

  return { kernel, hub, poller };
}

describe("AsyncJobPoller & A2A sleep/restart/HITL recovery", () => {
  it("sleeps on working A2A task, survives restart, wakes for HITL, and completes", async () => {
    const dir = makeTemp();
    let remoteState: "working" | "input-required" | "completed" = "working";
    let sendCalls = 0;

    const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method?: string;
        params?: { message?: { taskId?: string; parts?: Array<{ text?: string }> } };
      };
      if (body.method === "message/stream" || body.method === "message/send") {
        sendCalls++;
        if (body.params?.message?.taskId === "rt_async_1") {
          remoteState = "completed";
          return Response.json({
            jsonrpc: "2.0",
            result: {
              kind: "task",
              id: "rt_async_1",
              status: {
                state: "TASK_STATE_COMPLETED",
                message: {
                  parts: [
                    {
                      kind: "text",
                      text: `Done with ${body.params.message.parts?.[0]?.text ?? ""}`,
                    },
                  ],
                },
              },
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          result: {
            kind: "task",
            id: "rt_async_1",
            status: { state: "TASK_STATE_WORKING" },
          },
        });
      }
      if (body.method === "tasks/get") {
        if (remoteState === "working") {
          return Response.json({
            jsonrpc: "2.0",
            result: { kind: "task", id: "rt_async_1", status: { state: "TASK_STATE_WORKING" } },
          });
        }
        if (remoteState === "input-required") {
          return Response.json({
            jsonrpc: "2.0",
            result: {
              kind: "task",
              id: "rt_async_1",
              status: {
                state: "TASK_STATE_INPUT_REQUIRED",
                message: { parts: [{ kind: "text", text: "Which quarter?" }] },
              },
            },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          result: {
            kind: "task",
            id: "rt_async_1",
            status: {
              state: "TASK_STATE_COMPLETED",
              message: { parts: [{ kind: "text", text: "Final report" }] },
            },
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    // 1. First daemon instance: task enters sleeping when remote returns working.
    const inst1 = createWiredKernel(dir, mockFetch);
    inst1.kernel.boot();
    const session = inst1.kernel.createSession({ activeAgentId: "ext:remote-a2a:researcher" });
    const task = inst1.kernel.submitTask({
      sessionId: session.id,
      title: "Deep Research",
      goal: "Analyze Q4",
    });
    await inst1.kernel.waitForIdle();

    expect(inst1.kernel.store.getTaskOrThrow(task.id).status).toBe("sleeping");
    expect(inst1.kernel.store.getLastRunExternalRef(task.id)?.remoteTaskId).toBe("rt_async_1");
    expect(sendCalls).toBe(1);
    await inst1.kernel.shutdown();

    // 2. Restarted daemon instance: poller detects INPUT_REQUIRED and wakes task into HITL.
    const inst2 = createWiredKernel(dir, mockFetch);
    inst2.kernel.boot();
    await inst2.poller.tick();
    expect(inst2.kernel.store.getTaskOrThrow(task.id).status).toBe("sleeping");

    remoteState = "input-required";
    await inst2.poller.tick(Date.now() + 100);
    await inst2.kernel.waitForIdle();

    expect(inst2.kernel.store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");
    expect(sendCalls).toBe(1); // Never re-sent initial message on wake!
    const pending = inst2.kernel.store.listInteractions({ taskId: task.id, status: "pending" });
    expect(pending).toHaveLength(1);
    expect((pending[0]!.payload as { prompt?: string }).prompt).toBe("Which quarter?");

    // 3. User answers HITL question -> sends resume message with taskId -> completes.
    inst2.kernel.resolveInteraction(pending[0]!.id, { approved: true, answer: "Q4-2026" });
    await inst2.kernel.waitForIdle();

    const finalTask = inst2.kernel.store.getTaskOrThrow(task.id);
    expect(finalTask.status).toBe("completed");
    expect(finalTask.outcomeSummary).toBe("Done with Q4-2026");
    expect(sendCalls).toBe(2);
    await inst2.kernel.shutdown();
  });

  it("recovers crashed running A2A task with external_ref into sleeping and finishes via poller", async () => {
    const dir = makeTemp();
    let getCalls = 0;
    const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "tasks/get") {
        getCalls++;
        return Response.json({
          jsonrpc: "2.0",
          result: {
            kind: "task",
            id: "rt_crash_1",
            status: {
              state: "TASK_STATE_COMPLETED",
              message: {
                parts: [
                  { kind: "text", text: "Recovered after crash " },
                  { kind: "file", file: { name: "report.pdf", uri: "https://files.local/r.pdf" } },
                ],
              },
            },
          },
        });
      }
      return new Response("Unexpected call", { status: 500 });
    }) as unknown as typeof fetch;

    // Seed a simulated SIGKILL crash state: running task + running run with persisted external_ref.
    const seedDb = openKernelDb(join(dir, "nango.db"));
    const seedStore = new KernelStore(seedDb, new BlobStore(join(dir, "blobs")));
    const ses = seedStore.createSession({ activeAgentId: "ext:remote-a2a:researcher" });
    const task = seedStore.createTask({
      sessionId: ses.id,
      title: "Crashed A2A",
      goal: "Run job",
      status: "running",
    });
    const run = seedStore.createRun({
      taskId: task.id,
      executorKind: "a2a",
      agentId: "ext:remote-a2a:researcher",
    });
    seedStore.setRunExternalRef(run.id, {
      kind: "a2a",
      remoteTaskId: "rt_crash_1",
      endpoint: "http://127.0.0.1:7779/a2a/agents/researcher",
      pollEventType: "a2a.task.updated",
      meta: { endpointId: "remote-a2a", userId: "local" },
    });
    seedDb.close();

    // Reboot: recoverOnBoot moves it to sleeping instead of failing; poller completes it via single tasks/get.
    const rebooted = createWiredKernel(dir, mockFetch);
    const report = rebooted.kernel.boot();
    expect(report.resumedExternalTasks).toContain(task.id);
    expect(report.crashedTasks).not.toContain(task.id);
    const recoveredTask = rebooted.kernel.store.getTaskOrThrow(task.id);
    expect(recoveredTask.status).toBe("sleeping");
    expect(recoveredTask.waitFor?.timeoutAt).toBeTruthy();

    await rebooted.poller.tick();
    await rebooted.kernel.waitForIdle();

    const done = rebooted.kernel.store.getTaskOrThrow(task.id);
    expect(done.status).toBe("completed");
    expect(done.outcomeSummary).toBe(
      "Recovered after crash [report.pdf](https://files.local/r.pdf)",
    );
    expect(getCalls).toBe(1); // Reused wakeEvent payload without redundant second tasks/get!
    await rebooted.kernel.shutdown();
  });

  it("cancels sleeping remote A2A task and retries failed A2A task with a fresh send", async () => {
    const dir = makeTemp();
    const cancelledIds: string[] = [];
    let sendCount = 0;

    const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method?: string;
        params?: { id?: string };
      };
      if (body.method === "tasks/cancel") {
        if (body.params?.id) cancelledIds.push(body.params.id);
        return Response.json({ jsonrpc: "2.0", result: { id: body.params?.id } });
      }
      if (body.method === "message/stream" || body.method === "message/send") {
        sendCount++;
        if (sendCount === 1) {
          return Response.json({
            jsonrpc: "2.0",
            result: { kind: "task", id: "rt_cancel_1", status: { state: "TASK_STATE_WORKING" } },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          result: {
            kind: "task",
            id: "rt_retry_2",
            artifacts: [],
            status: {
              state: "TASK_STATE_COMPLETED",
              message: { parts: [{ kind: "text", text: "Fresh retry succeeded" }] },
            },
          },
        });
      }
      return new Response("Unexpected call", { status: 500 });
    }) as unknown as typeof fetch;

    const { kernel } = createWiredKernel(dir, mockFetch);
    kernel.boot();
    const session = kernel.createSession({ activeAgentId: "ext:remote-a2a:researcher" });
    const task = kernel.submitTask({ sessionId: session.id, title: "Job", goal: "Run" });
    await kernel.waitForIdle();
    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("sleeping");

    // Cancel while sleeping -> must forward tasks/cancel to remote server.
    kernel.cancelTask(task.id);
    await new Promise((r) => setTimeout(r, 20));
    expect(cancelledIds).toEqual(["rt_cancel_1"]);

    // Retry cancelled task -> must send a fresh request instead of polling old remoteTaskId.
    kernel.retryTask(task.id);
    await kernel.waitForIdle();
    const done = kernel.store.getTaskOrThrow(task.id);
    expect(done.status).toBe("completed");
    expect(done.outcomeSummary).toBe("Fresh retry succeeded");
    expect(sendCount).toBe(2);
    await kernel.shutdown();
  });

  it("handles multi-round HITL sleep cycles without dedupeKey collision and reads status text when artifacts is empty", async () => {
    const dir = makeTemp();
    let round = 0;

    const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method?: string;
        params?: { message?: { taskId?: string; parts?: Array<{ text?: string }> } };
      };
      if (body.method === "message/stream" || body.method === "message/send") {
        round++;
        if (round <= 2) {
          return Response.json({
            jsonrpc: "2.0",
            result: { kind: "task", id: "rt_multi_1", status: { state: "TASK_STATE_WORKING" } },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          result: {
            kind: "task",
            id: "rt_multi_1",
            artifacts: [],
            status: {
              state: "TASK_STATE_COMPLETED",
              message: {
                parts: [{ kind: "text", text: `Final ${body.params?.message?.parts?.[0]?.text}` }],
              },
            },
          },
        });
      }
      if (body.method === "tasks/get") {
        return Response.json({
          jsonrpc: "2.0",
          result: {
            kind: "task",
            id: "rt_multi_1",
            artifacts: [],
            status: {
              state: "TASK_STATE_INPUT_REQUIRED",
              message: { parts: [{ kind: "text", text: `Question ${round}` }] },
            },
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const { kernel, poller } = createWiredKernel(dir, mockFetch);
    try {
      kernel.boot();
      const session = kernel.createSession({ activeAgentId: "ext:remote-a2a:researcher" });
      const task = kernel.submitTask({ sessionId: session.id, title: "Multi HITL", goal: "Go" });
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(task.id).status).toBe("sleeping");

      // Round 1: wake -> input_required -> answer -> sleep again.
      await poller.tick();
      await kernel.waitForIdle();
      const p1 = kernel.store.listInteractions({ taskId: task.id, status: "pending" });
      expect(p1).toHaveLength(1);
      expect((p1[0]!.payload as { prompt?: string }).prompt).toBe("Question 1");
      kernel.resolveInteraction(p1[0]!.id, { approved: true, answer: "A1" });
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(task.id).status).toBe("sleeping");

      // Round 2: second input_required on the SAME remoteTaskId must wake immediately.
      await poller.tick(Date.now() + 100);
      await kernel.waitForIdle();
      const p2 = kernel.store.listInteractions({ taskId: task.id, status: "pending" });
      expect(p2).toHaveLength(1);
      expect((p2[0]!.payload as { prompt?: string }).prompt).toBe("Question 2");
      kernel.resolveInteraction(p2[0]!.id, { approved: true, answer: "A2" });
      await kernel.waitForIdle();

      const done = kernel.store.getTaskOrThrow(task.id);
      expect(done.status).toBe("completed");
      expect(done.outcomeSummary).toBe("Final A2");
    } finally {
      await kernel.shutdown();
    }
  });

  it("does not turn non-pollable REST (Dify) tasks into sleeping zombies on crash recovery", async () => {
    const dir = makeTemp();
    const mockFetch = vi.fn() as unknown as typeof fetch;

    const seedDb = openKernelDb(join(dir, "nango.db"));
    const seedStore = new KernelStore(seedDb, new BlobStore(join(dir, "blobs")));
    const ses = seedStore.createSession({ activeAgentId: "ext:dify:bot" });
    const task = seedStore.createTask({
      sessionId: ses.id,
      title: "Dify chat",
      goal: "Hello",
      status: "running",
    });
    const run = seedStore.createRun({
      taskId: task.id,
      executorKind: "rest",
      agentId: "ext:dify:bot",
    });
    seedStore.setRunExternalRef(run.id, {
      kind: "rest",
      remoteTaskId: "dify_task_1",
      endpoint: "http://127.0.0.1:8080/v1",
      contextId: "conv_1",
    });
    seedDb.close();

    const rebooted = createWiredKernel(dir, mockFetch);
    const report = rebooted.kernel.boot();
    expect(report.resumedExternalTasks).not.toContain(task.id);
    expect(report.crashedTasks).toContain(task.id);
    expect(rebooted.kernel.store.getTaskOrThrow(task.id).status).toBe("failed");
    await rebooted.kernel.shutdown();
  });

  it("polls generic sleeping tasks via waitFor.meta without requiring ExternalRunRef (Scenario A ready)", async () => {
    const dir = makeTemp();
    const { kernel, poller } = createWiredKernel(dir, vi.fn() as unknown as typeof fetch);
    let resumedCalled = false;
    kernel.registerExecutor({
      kind: "builtin",
      start() {
        resumedCalled = true;
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ value: { status: "completed" as const }, done: true }),
          }),
        };
      },
      async cancel() {},
    });
    try {
      kernel.boot();
      const ses = kernel.createSession();
      const task = kernel.store.createTask({
        sessionId: ses.id,
        title: "Async MCP tool",
        goal: "Run analytics",
        status: "sleeping",
      });
      kernel.store.updateTask(task.id, {
        waitFor: {
          eventTypes: ["async_tool.completed"],
          meta: { kind: "mcp", jobId: "mcp_job_42", toolCallId: "tc_1" },
        },
      });

      const seenMeta: Array<Record<string, unknown>> = [];
      poller.register("mcp", async (_t, meta) => {
        seenMeta.push(meta);
        return { state: "completed", eventType: "async_tool.completed", payload: { ok: true } };
      });

      await poller.tick();
      await kernel.waitForIdle();
      expect(seenMeta).toEqual([{ kind: "mcp", jobId: "mcp_job_42", toolCallId: "tc_1" }]);
      expect(resumedCalled).toBe(true);
      expect(kernel.store.getTaskOrThrow(task.id).status).toBe("completed");
    } finally {
      await kernel.shutdown();
    }
  });

  it("re-sleeps slow remote A2A jobs on wait expiry before job deadline and only cancels after deadline (A-3)", async () => {
    const dir = makeTemp();
    let remoteState: "TASK_STATE_WORKING" | "TASK_STATE_COMPLETED" = "TASK_STATE_WORKING";
    let cancelCalls = 0;

    const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "message/stream" || body.method === "message/send") {
        return Response.json({
          jsonrpc: "2.0",
          result: { kind: "task", id: "rt_slow_1", status: { state: "TASK_STATE_WORKING" } },
        });
      }
      if (body.method === "tasks/get") {
        return Response.json({
          jsonrpc: "2.0",
          result: {
            kind: "task",
            id: "rt_slow_1",
            status: {
              state: remoteState,
              ...(remoteState === "TASK_STATE_COMPLETED"
                ? { message: { parts: [{ kind: "text", text: "Slow remote finished!" }] } }
                : {}),
            },
          },
        });
      }
      if (body.method === "tasks/cancel") {
        cancelCalls++;
        return Response.json({ jsonrpc: "2.0", result: { ok: true } });
      }
      return new Response("Unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const inst = createWiredKernel(dir, mockFetch);
    inst.kernel.boot();
    try {
      const ses = inst.kernel.createSession({ activeAgentId: "ext:remote-a2a:researcher" });
      const task = inst.kernel.submitTask({
        sessionId: ses.id,
        title: "Slow A2A",
        goal: "Run long report",
      });
      await inst.kernel.waitForIdle();
      expect(inst.kernel.store.getTaskOrThrow(task.id).status).toBe("sleeping");

      // Simulate first wait window expiring while job deadline is still far in the future.
      inst.kernel.store.updateTask(task.id, {
        waitFor: {
          eventTypes: ["a2a.task.updated"],
          meta: { kind: "a2a", remoteTaskId: "rt_slow_1" },
          timeoutAt: new Date(Date.now() - 1000).toISOString(),
        },
      });
      inst.kernel.tickTimeouts();
      await inst.kernel.waitForIdle();

      // Must NOT cancel the slow remote job — must re-sleep!
      expect(cancelCalls).toBe(0);
      expect(inst.kernel.store.getTaskOrThrow(task.id).status).toBe("sleeping");

      // Now remote finishes -> poller wakes and completes it cleanly.
      remoteState = "TASK_STATE_COMPLETED";
      await inst.poller.tick();
      await inst.kernel.waitForIdle();
      expect(inst.kernel.store.getTaskOrThrow(task.id).status).toBe("completed");
      expect(inst.kernel.store.getTaskOrThrow(task.id).outcomeSummary).toBe(
        "Slow remote finished!",
      );
      expect(cancelCalls).toBe(0);
    } finally {
      await inst.kernel.shutdown();
    }
  });

  it("enforces opt-in proactive rule: disabled, enabled+inboxEvents, cooldown, missing target, and sleeping wait", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    let executorRuns = 0;
    kernel.registerExecutor({
      kind: "builtin",
      start() {
        executorRuns++;
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({
              value: { status: "completed" as const, summary: "Handled alert" },
              done: true,
            }),
          }),
        };
      },
      async cancel() {},
    });
    kernel.boot();

    try {
      const ses = kernel.createSession();
      const resolveTarget = (agentId: string) => ({
        agentId: `resolved:${agentId}`,
        executorKind: "builtin",
        strategy: "react" as const,
        approvalMode: "auto" as const,
        approvalModeSource: "agent" as const,
      });

      // 1. Disabled by default: returns [], event stays unread, 0 tasks created.
      kernel.submitInboxEvent({
        sessionId: ses.id,
        source: "trigger",
        eventType: "webhook.alert",
        dedupeKey: "alert_1",
        payload: { severity: "high" },
      });
      const ev1Id = kernel.store.listInbox({ sessionId: ses.id })[0]!.id;
      const disabledEngine = new ProactiveRuleEngine({
        kernel,
        resolveTarget,
        rule: {
          id: "alert-triage",
          enabled: false,
          eventTypes: ["webhook.alert"],
          targetAgentId: "supervisor",
        },
      });
      expect(disabledEngine.evaluate()).toHaveLength(0);
      expect(kernel.store.getInbox(ev1Id)?.status).toBe("unread");
      expect(executorRuns).toBe(0);

      // 2. Missing target: evaluate() throws before consuming any inbox events or creating tasks.
      const missingTargetEngine = new ProactiveRuleEngine({
        kernel,
        resolveTarget: () => {
          throw new Error("Agent not found: 'ghost'");
        },
        rule: {
          id: "alert-triage",
          enabled: true,
          eventTypes: ["webhook.alert"],
          targetAgentId: "ghost",
        },
      });
      expect(() => missingTargetEngine.evaluate()).toThrow(/Agent not found/);
      expect(kernel.store.getInbox(ev1Id)?.status).toBe("unread");
      expect(kernel.store.listTasks({ sessionId: ses.id })).toHaveLength(0);

      // 3. Event owned by a sleeping task's waitFor is skipped and remains unread.
      const sleeperSes = kernel.createSession();
      const sleeper = kernel.store.createTask({
        sessionId: sleeperSes.id,
        title: "Waiting task",
        goal: "Wait for webhook.alert",
        status: "sleeping",
      });
      kernel.store.updateTask(sleeper.id, {
        waitFor: { eventTypes: ["webhook.alert"], meta: { ticket: "T-1" } },
      });
      const waitedEv = kernel.store.enqueueInbox({
        sessionId: sleeperSes.id,
        source: "trigger",
        eventType: "webhook.alert",
        dedupeKey: "alert_waited",
        payload: { ticket: "T-1" },
      });

      // 4. Enabled rule coalesces eligible events into 1 unattended task with full inboxEvents,
      // uses resolver's agent/strategy/approvalMode, ignores self-triggered events, and marks consumed.
      kernel.submitInboxEvent({
        sessionId: ses.id,
        source: "trigger",
        eventType: "webhook.alert",
        dedupeKey: "alert_2",
        payload: { severity: "critical" },
      });
      kernel.submitInboxEvent({
        sessionId: ses.id,
        source: "trigger",
        eventType: "webhook.alert",
        dedupeKey: "alert_self",
        payload: { proactiveRuleId: "alert-triage" },
      });

      const now = Date.now();
      const enabledEngine = new ProactiveRuleEngine({
        kernel,
        resolveTarget,
        rule: {
          id: "alert-triage",
          enabled: true,
          eventTypes: ["webhook.alert"],
          targetAgentId: "supervisor",
          cooldownMs: 60_000,
          maxTasksPerHour: 2,
        },
      });
      const created = enabledEngine.evaluate(now);
      expect(created).toHaveLength(1);
      const task = created[0]!;
      expect(task.agentId).toBe("resolved:supervisor");
      expect(task.executorKind).toBe("builtin");
      expect(task.strategy).toBe("react");
      expect(task.approvalMode).toBe("auto");
      expect(task.unattended).toBe(true);
      expect(task.goal).not.toContain("critical"); // Never concatenate untrusted payload into goal
      const inboxEvents = (
        task.input as {
          inboxEvents?: Array<{
            id: string;
            source: string;
            eventType: string;
            payload: unknown;
            createdAt: string;
          }>;
        }
      )?.inboxEvents;
      expect(inboxEvents).toHaveLength(2);
      expect(inboxEvents?.[0]).toMatchObject({
        id: ev1Id,
        source: "trigger",
        eventType: "webhook.alert",
        payload: { severity: "high" },
      });
      expect(typeof inboxEvents?.[0]?.createdAt).toBe("string");
      expect(kernel.store.getInbox(ev1Id)?.status).toBe("consumed");
      // Sleeping task's event was NOT stolen.
      expect(kernel.store.getInbox(waitedEv.record.id)?.status).toBe("unread");

      await kernel.waitForIdle();
      expect(executorRuns).toBe(1);

      // 5. Repeated evaluation within cooldown does not create a second task.
      kernel.submitInboxEvent({
        sessionId: ses.id,
        source: "trigger",
        eventType: "webhook.alert",
        dedupeKey: "alert_3",
        payload: { severity: "medium" },
      });
      expect(enabledEngine.evaluate(now + 1000)).toHaveLength(0);
      expect(executorRuns).toBe(1);
    } finally {
      await kernel.shutdown();
    }
  });

  it("never steals wakeReceiptId-reserved events or task_result events during queued wake window (P1-3)", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir, maxConcurrentRuns: 1 });
    let releaseBlocker!: () => void;
    const blockerStarted = new Promise<void>((resolve) => {
      kernel.registerExecutor({
        kind: "builtin",
        start(ctx) {
          return {
            [Symbol.asyncIterator]: () => ({
              next: async () => {
                if (ctx.task.title === "Blocker") {
                  resolve();
                  await new Promise<void>((r) => {
                    releaseBlocker = r;
                  });
                }
                return {
                  value: {
                    status: "completed" as const,
                    summary: ctx.wakeEvent?.eventType ?? "ok",
                  },
                  done: true as const,
                };
              },
            }),
          };
        },
        async cancel() {},
      });
    });
    kernel.boot();

    try {
      // 1. Occupy the single concurrency slot with a running blocker task.
      const blockerSes = kernel.createSession();
      kernel.submitTask({ sessionId: blockerSes.id, title: "Blocker", goal: "hold slot" });
      await blockerStarted;

      // 2. Create a sleeping task waiting on webhook.alert, then wake it via real submitInboxEvent.
      const waiterSes = kernel.createSession();
      const waiter = kernel.store.createTask({
        sessionId: waiterSes.id,
        title: "Waiter",
        goal: "wait for alert",
        status: "sleeping",
      });
      kernel.store.updateTask(waiter.id, {
        waitFor: { eventTypes: ["webhook.alert"], meta: { ticket: "T-99" } },
      });

      const woken = kernel.submitInboxEvent({
        sessionId: waiterSes.id,
        source: "trigger",
        eventType: "webhook.alert",
        dedupeKey: "alert_woken_reserved",
        payload: { ticket: "T-99" },
      });
      expect(woken.wokenTasks.map((t) => t.id)).toEqual([waiter.id]);
      // Waiter is now queued with waitFor=null and wakeReceiptId set, while inbox event is still unread.
      const queuedWaiter = kernel.store.getTaskOrThrow(waiter.id);
      expect(queuedWaiter.status).toBe("queued");
      expect(queuedWaiter.waitFor).toBeNull();
      expect(queuedWaiter.wakeReceiptId).toBeTruthy();

      // Also enqueue a task_result event matching the same eventType -> must be skipped too.
      const taskResultSes = kernel.createSession();
      kernel.submitInboxEvent({
        sessionId: taskResultSes.id,
        source: "task_result",
        eventType: "webhook.alert",
        dedupeKey: "task_result_should_skip",
        payload: { ok: true },
      });

      // 3. Proactive scan during the queued window must NOT create any new task or steal the receipt.
      const engine = new ProactiveRuleEngine({
        kernel,
        resolveTarget: (agentId) => ({
          agentId,
          executorKind: "builtin",
          strategy: "react",
          approvalMode: "auto",
          approvalModeSource: "agent",
        }),
        rule: {
          id: "alert-triage",
          enabled: true,
          eventTypes: ["webhook.alert"],
          targetAgentId: "supervisor",
        },
      });
      expect(engine.evaluate()).toHaveLength(0);
      expect(kernel.store.getInbox(queuedWaiter.wakeReceiptId!)?.status).toBe("unread");

      // Release blocker so the woken task completes and consumes its own wake receipt.
      releaseBlocker();
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(waiter.id).status).toBe("completed");
      expect(kernel.store.getTaskOrThrow(waiter.id).outcomeSummary).toBe("webhook.alert");
      expect(kernel.store.getInbox(queuedWaiter.wakeReceiptId!)?.status).toBe("consumed");
    } finally {
      releaseBlocker?.();
      await kernel.shutdown();
    }
  });
});
