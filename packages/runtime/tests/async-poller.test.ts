import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalAgentHub } from "@nango/domain-executors";
import { NangoKernel } from "@nango/kernel";
import type { ExternalEndpointConfig } from "@nango/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncJobPoller } from "../src/index.js";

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
  poller.register("a2a", async (_task, ref, signal) => {
    const res = await hub.a2a.pollTask(ref, signal);
    return { state: res.state, eventType: "a2a.task.updated" };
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
    const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "tasks/get") {
        return Response.json({
          jsonrpc: "2.0",
          result: {
            kind: "task",
            id: "rt_crash_1",
            status: {
              state: "TASK_STATE_COMPLETED",
              message: { parts: [{ kind: "text", text: "Recovered after crash" }] },
            },
          },
        });
      }
      return new Response("Unexpected call", { status: 500 });
    }) as unknown as typeof fetch;

    // Seed a simulated SIGKILL crash state: running task + running run with persisted external_ref.
    const seed = createWiredKernel(dir, mockFetch);
    const ses = seed.kernel.store.createSession({ activeAgentId: "ext:remote-a2a:researcher" });
    const task = seed.kernel.store.createTask({
      sessionId: ses.id,
      title: "Crashed A2A",
      goal: "Run job",
      status: "running",
    });
    const run = seed.kernel.store.createRun({
      taskId: task.id,
      executorKind: "a2a",
      agentId: "ext:remote-a2a:researcher",
    });
    seed.kernel.store.setRunExternalRef(run.id, {
      kind: "a2a",
      remoteTaskId: "rt_crash_1",
      endpoint: "http://127.0.0.1:7779/a2a/agents/researcher",
      meta: { endpointId: "remote-a2a", userId: "local" },
    });
    seed.kernel.db.close();

    // Reboot: recoverOnBoot moves it to sleeping instead of failing; poller completes it via tasks/get.
    const rebooted = createWiredKernel(dir, mockFetch);
    const report = rebooted.kernel.boot();
    expect(report.resumedExternalTasks).toContain(task.id);
    expect(report.crashedTasks).not.toContain(task.id);
    expect(rebooted.kernel.store.getTaskOrThrow(task.id).status).toBe("sleeping");

    await rebooted.poller.tick();
    await rebooted.kernel.waitForIdle();

    const done = rebooted.kernel.store.getTaskOrThrow(task.id);
    expect(done.status).toBe("completed");
    expect(done.outcomeSummary).toBe("Recovered after crash");
    await rebooted.kernel.shutdown();
  });
});
