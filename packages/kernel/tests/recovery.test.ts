import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BlobStore,
  INTERRUPTED_TOOL_RESULT,
  KernelStore,
  NangoKernel,
  markGracefulShutdown,
  openKernelDb,
  recoverOnBoot,
} from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-recovery-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("recovery & graceful shutdown", () => {
  it("backfills interrupted tool results on crash and preserves pending interactions", () => {
    const dir = makeTemp();
    const db = openKernelDb(join(dir, "nango.db"));
    const store = new KernelStore(db, new BlobStore(join(dir, "blobs")));

    const ses = store.createSession({ activeAgentId: "supervisor" });
    store.updateSession(ses.id, { state: "busy" });

    // Task A crashed mid-flight with an unfinished tool call.
    const taskA = store.createTask({
      sessionId: ses.id,
      title: "A",
      goal: "gA",
      status: "running",
    });
    const runA = store.createRun({
      taskId: taskA.id,
      executorKind: "builtin",
      agentId: "supervisor",
    });
    store.appendRunEvent(runA.id, 1, "tool.call", { toolCallId: "tc_done", toolName: "read" });
    store.appendRunEvent(runA.id, 1, "tool.result", {
      toolCallId: "tc_done",
      toolName: "read",
      result: "ok",
    });
    store.appendRunEvent(runA.id, 2, "tool.call", {
      toolCallId: "tc_orphan",
      toolName: "write_db",
    });

    // Task B is waiting for user approval — MUST remain untouched across restart.
    const taskB = store.createTask({
      sessionId: ses.id,
      title: "B",
      goal: "gB",
      status: "waiting_interaction",
    });
    const runB = store.createRun({
      taskId: taskB.id,
      executorKind: "builtin",
      agentId: "supervisor",
    });
    store.commitStepCheckpoint({
      runId: runB.id,
      taskId: taskB.id,
      stepNo: 1,
      events: [],
      runStatus: "waiting",
      taskStatus: "waiting_interaction",
      interaction: { kind: "approval", title: "Approve write", payload: { sql: "DELETE ..." } },
    });

    const report = recoverOnBoot(store);
    expect(report.recoveredRuns).toEqual([runA.id]);
    expect(report.crashedTasks).toEqual([taskA.id]);
    expect(report.backfilledToolCalls).toBe(1);
    expect(report.preservedInteractions).toBe(1);

    expect(store.getTaskOrThrow(taskA.id).status).toBe("failed");
    expect(store.getTaskOrThrow(taskA.id).error).toBe("process_crashed");
    expect(store.getTaskOrThrow(taskB.id).status).toBe("waiting_interaction");
    expect(store.getSessionOrThrow(ses.id).state).toBe("idle");

    const evtsA = store.listRunEvents(runA.id);
    const backfilled = evtsA.find(
      (e) =>
        e.eventType === "tool.result" &&
        (e.payload as { toolCallId: string }).toolCallId === "tc_orphan",
    );
    expect(backfilled).toBeDefined();
    expect((backfilled!.payload as { result: unknown }).result).toEqual(INTERRUPTED_TOOL_RESULT);
    db.close();
  });

  it("requeues active tasks on graceful shutdown", () => {
    const dir = makeTemp();
    const db = openKernelDb(join(dir, "nango.db"));
    const store = new KernelStore(db, new BlobStore(join(dir, "blobs")));

    const ses = store.createSession({ activeAgentId: "supervisor" });
    const task = store.createTask({
      sessionId: ses.id,
      title: "Graceful",
      goal: "g",
      status: "running",
    });
    const run = store.createRun({
      taskId: task.id,
      executorKind: "builtin",
      agentId: "supervisor",
    });

    markGracefulShutdown(store, [{ runId: run.id, task }]);
    expect(store.getRunOrThrow(run.id).status).toBe("interrupted");
    expect(store.getTaskOrThrow(task.id).status).toBe("queued");
    db.close();

    // Reopen with NangoKernel.boot() -> queued task is automatically scheduled and completed.
    const kernel = new NangoKernel({ dataDir: dir });
    const executed: string[] = [];
    kernel.registerExecutor({
      kind: "builtin",
      start(ctx) {
        executed.push(ctx.task.id);
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ value: undefined as never, done: true }),
          }),
        };
      },
      async cancel() {},
    });
    kernel.boot();
    return kernel.waitForIdle().then(async () => {
      expect(executed).toEqual([task.id]);
      expect(kernel.store.getTaskOrThrow(task.id).status).toBe("completed");
      await kernel.shutdown();
    });
  });

  it("cancels pending interactions when cancelling a task", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    kernel.boot();
    const ses = kernel.createSession();
    const task = kernel.store.createTask({
      sessionId: ses.id,
      title: "Wait",
      goal: "g",
      status: "waiting_interaction",
    });
    const run = kernel.store.createRun({
      taskId: task.id,
      executorKind: "builtin",
      agentId: "supervisor",
    });
    const { interaction } = kernel.store.commitStepCheckpoint({
      runId: run.id,
      taskId: task.id,
      stepNo: 1,
      events: [],
      runStatus: "waiting",
      taskStatus: "waiting_interaction",
      interaction: { kind: "approval", title: "Approve", payload: {} },
    });

    kernel.cancelTask(task.id);
    expect(kernel.store.getTaskOrThrow(task.id).status).toBe("cancelled");
    expect(kernel.store.getInteractionOrThrow(interaction!.id).status).toBe("cancelled");
    expect(kernel.store.getRunOrThrow(run.id).status).toBe("cancelled");
    await kernel.shutdown();
  });

  it("broadcasts primitive/failure CanonicalEvents and wakes join_all parent when waiting child is cancelled", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const seenTypes: string[] = [];
    kernel.on("event", (ev: { type: string }) => seenTypes.push(ev.type));

    kernel.registerExecutor({
      kind: "builtin",
      start(ctx) {
        return {
          [Symbol.asyncIterator]: () => {
            let done = false;
            return {
              next: async () => {
                if (!done) {
                  done = true;
                  if (ctx.task.title === "Boom") {
                    await ctx.primitives.handoff("specialist", "hand off before fail");
                    throw new Error("simulated failure");
                  }
                }
                return { value: undefined as never, done: true };
              },
            };
          },
        };
      },
      async cancel() {},
    });
    kernel.boot();

    // 1. Primitive handoff & executor error both emit CanonicalEvents on kernel "event"
    const ses = kernel.createSession();
    kernel.submitTask({ sessionId: ses.id, title: "Boom", goal: "fail" });
    await kernel.waitForIdle();
    expect(seenTypes).toContain("handoff.completed");
    expect(seenTypes).toContain("run.failed");

    // 2. Cancelling a waiting_interaction child in a join_group wakes the sleeping parent
    const parent = kernel.store.createTask({
      sessionId: ses.id,
      title: "Parent",
      goal: "wait",
      status: "sleeping",
    });
    kernel.store.updateTask(parent.id, {
      waitFor: { eventTypes: ["join_group.completed"], meta: { groupId: "g_cancel" } },
    });
    const child = kernel.store.createTask({
      sessionId: ses.id,
      parentTaskId: parent.id,
      title: "Child",
      goal: "c",
      joinGroupId: "g_cancel",
      deliveryMode: "join_all",
      status: "waiting_interaction",
    });
    kernel.cancelTask(child.id);
    await kernel.waitForIdle();
    expect(kernel.store.getTaskOrThrow(parent.id).status).toBe("completed");

    // 3. Boot self-heal cancels orphan pending interactions & expires past-deadline interactions.
    const expiredTask = kernel.store.createTask({
      sessionId: ses.id,
      title: "Expiring",
      goal: "g",
      status: "waiting_interaction",
    });
    const expRun = kernel.store.createRun({
      taskId: expiredTask.id,
      executorKind: "builtin",
      agentId: "supervisor",
    });
    kernel.store.commitStepCheckpoint({
      runId: expRun.id,
      taskId: expiredTask.id,
      stepNo: 1,
      events: [],
      runStatus: "waiting",
      taskStatus: "waiting_interaction",
      interaction: {
        kind: "approval",
        title: "Timed approval",
        payload: {},
        expiresAt: "2020-01-01T00:00:00.000Z",
      },
    });
    kernel.tickTimeouts("2026-01-01T00:00:00.000Z");
    expect(kernel.store.getTaskOrThrow(expiredTask.id).status).toBe("failed");
    expect(kernel.store.getTaskOrThrow(expiredTask.id).error).toBe("interaction_expired");

    await kernel.shutdown();
  });

  it("requeues active task when executor returns cleanly on graceful shutdown abort", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    let resolveStarted: (() => void) | null = null;
    const started = new Promise<void>((res) => {
      resolveStarted = res;
    });
    const notifications: unknown[] = [];
    kernel.registerDeliveryChannel({
      id: "desktop",
      async send(item) {
        notifications.push(item.payload);
      },
    });
    kernel.registerExecutor({
      kind: "builtin",
      start(_ctx, signal) {
        return {
          [Symbol.asyncIterator]: () => {
            let done = false;
            return {
              next: async () => {
                if (!done) {
                  done = true;
                  resolveStarted?.();
                  await new Promise<void>((res) => {
                    if (signal.aborted) return res();
                    signal.addEventListener("abort", () => res(), { once: true });
                  });
                }
                return { value: undefined as never, done: true };
              },
            };
          },
        };
      },
      async cancel() {},
    });
    kernel.boot();
    const ses = kernel.createSession();
    const task = kernel.submitTask({ sessionId: ses.id, title: "Long", goal: "keep going" });
    await started;

    await kernel.shutdown();
    expect(notifications).toHaveLength(0);

    const k2 = new NangoKernel({ dataDir: dir });
    const resumed: string[] = [];
    k2.registerExecutor({
      kind: "builtin",
      start(ctx) {
        resumed.push(ctx.task.id);
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ value: undefined as never, done: true }),
          }),
        };
      },
      async cancel() {},
    });
    k2.boot();
    expect(resumed.length).toBeLessThanOrEqual(1);
    await k2.waitForIdle();
    expect(resumed).toEqual([task.id]);
    expect(k2.store.getTaskOrThrow(task.id).status).toBe("completed");
    await k2.shutdown();
  });

  it("isolates sessions, tasks, events, outbox, and mutations across users", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    const seenEventUsers: Array<string | undefined> = [];
    kernel.on("event", (ev: { userId?: string }) => seenEventUsers.push(ev.userId));

    kernel.registerExecutor({
      kind: "builtin",
      start(ctx) {
        return {
          [Symbol.asyncIterator]: () => {
            let done = false;
            return {
              next: async () => {
                if (!done) {
                  done = true;
                  expect(ctx.userId).toBe(kernel.store.getSessionOrThrow(ctx.sessionId).userId);
                  if (ctx.task.title === "Alice ask") {
                    await ctx.primitives.ask({ kind: "question", title: "Confirm?", payload: {} });
                  }
                }
                return { value: undefined as never, done: true };
              },
            };
          },
        };
      },
      async cancel() {},
    });
    kernel.boot();

    const sesAlice = kernel.createSession({ userId: "alice" });
    const sesBob = kernel.createSession({ userId: "bob" });
    const taskAlice = kernel.submitTask({
      sessionId: sesAlice.id,
      userId: "alice",
      title: "Alice ask",
      goal: "gA",
    });
    const taskBob = kernel.submitTask({
      sessionId: sesBob.id,
      userId: "bob",
      title: "Bob task",
      goal: "gB",
    });
    await kernel.waitForIdle();

    expect(kernel.getTaskBoard({ userId: "alice" }).map((b) => b.task.id)).toEqual([taskAlice.id]);
    expect(kernel.getTaskBoard({ userId: "bob" }).map((b) => b.task.id)).toEqual([taskBob.id]);
    expect(seenEventUsers.every((u) => u === "alice" || u === "bob")).toBe(true);
    expect((kernel.store.listOutbox(taskAlice.id)[0]?.payload as { userId?: string })?.userId).toBe(
      "alice",
    );

    // Cross-user mutations are rejected with POLICY_DENIED.
    expect(() =>
      kernel.submitTask({ sessionId: sesAlice.id, userId: "bob", title: "x", goal: "y" }),
    ).toThrow(/another user/i);
    expect(() => kernel.cancelTask(taskAlice.id, "bob")).toThrow(/another user/i);
    expect(() => kernel.retryTask(taskBob.id, "alice")).toThrow(/another user/i);

    const aliceInt = kernel.store.listInteractions({ taskId: taskAlice.id, status: "pending" })[0]!;
    expect(() => kernel.resolveInteraction(aliceInt.id, { approved: true }, "bob")).toThrow(
      /another user/i,
    );
    await kernel.shutdown();
  });
});
