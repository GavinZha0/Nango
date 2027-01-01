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
            next: async () => ({ value: { status: "completed" as const }, done: true }),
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
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              if (ctx.task.title === "Boom") {
                await ctx.primitives.handoff("specialist", "hand off before fail");
                throw new Error("simulated failure");
              }
              return { value: { status: "completed" as const }, done: true };
            },
          }),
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
      waitFor: { eventTypes: ["join_group.completed"], meta: { joinGroupId: "g_cancel" } },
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
            next: async () => ({ value: { status: "completed" as const }, done: true }),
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
      unattended: true,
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
    expect(
      (kernel.store.notifications.listOutbox(taskAlice.id)[0]?.payload as { userId?: string })
        ?.userId,
    ).toBe("alice");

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

  it("enforces explicit executor outcomes, atomic deduped finishRun, stale attempt rejection, and scoped join wake (K-2, K-3, K-4)", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });

    let releaseCancelRace!: () => void;
    let cancelRaceStarted!: () => void;
    const cancelRaceReady = new Promise<void>((r) => {
      cancelRaceStarted = r;
    });

    kernel.registerExecutor({
      kind: "builtin",
      start(ctx) {
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              if (ctx.task.title === "SilentEnd") {
                return { value: undefined as never, done: true };
              }
              if (ctx.task.title === "ThrowNotify") {
                throw new Error("boom_once");
              }
              if (ctx.task.title === "CancelRace") {
                cancelRaceStarted();
                await new Promise<void>((r) => {
                  releaseCancelRace = r;
                });
                return {
                  value: { status: "completed" as const, summary: "too late" },
                  done: true,
                };
              }
              return {
                value: { status: "completed" as const, summary: `ok:${ctx.task.title}` },
                done: true,
              };
            },
          }),
        };
      },
      async cancel() {},
    });
    kernel.boot();

    try {
      const ses = kernel.createSession();

      // K-2: Stream ending silently fails with executor_no_outcome (never inferred completed).
      const silent = kernel.submitTask({
        sessionId: ses.id,
        title: "SilentEnd",
        goal: "no outcome",
      });
      await kernel.waitForIdle();
      const silentFinal = kernel.store.getTaskOrThrow(silent.id);
      expect(silentFinal.status).toBe("failed");
      expect(silentFinal.error).toBe("executor_no_outcome");

      // K-3: Throwing executor on an unattended notify task produces EXACTLY ONE task.failed outbox row.
      const boom = kernel.submitTask({
        sessionId: ses.id,
        title: "ThrowNotify",
        goal: "throw",
        deliveryMode: "notify",
        unattended: true,
      });
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(boom.id).status).toBe("failed");
      expect(kernel.store.notifications.listOutbox(boom.id)).toHaveLength(1);

      // Interactive (attended) tasks do NOT emit outbox notifications on terminal transition.
      const interactiveTask = kernel.submitTask({
        sessionId: ses.id,
        title: "InteractiveDone",
        goal: "done",
        deliveryMode: "notify",
        unattended: false,
      });
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(interactiveTask.id).status).toBe("completed");
      expect(kernel.store.notifications.listOutbox(interactiveTask.id)).toHaveLength(0);

      // K-3: Stale attempt's late finishRun is rejected.
      const staleTask = kernel.store.createTask({
        sessionId: ses.id,
        title: "StaleAttempt",
        goal: "test",
        status: "running",
      });
      const r1 = kernel.store.createRun({
        taskId: staleTask.id,
        executorKind: "builtin",
        agentId: "supervisor",
      });
      const r2 = kernel.store.createRun({
        taskId: staleTask.id,
        executorKind: "builtin",
        agentId: "supervisor",
      });
      const staleRes = kernel.finishRun({
        taskId: staleTask.id,
        runId: r1.id,
        status: "completed",
      });
      expect(staleRes.transitioned).toBe(false);
      expect(kernel.store.getTaskOrThrow(staleTask.id).status).toBe("running");
      const currentRes = kernel.finishRun({
        taskId: staleTask.id,
        runId: r2.id,
        status: "completed",
      });
      expect(currentRes.transitioned).toBe(true);
      expect(kernel.store.getTaskOrThrow(staleTask.id).status).toBe("completed");

      // K-3: Cancel racing with active run commits cancelled once with a single outbox row.
      const raceTask = kernel.submitTask({
        sessionId: ses.id,
        title: "CancelRace",
        goal: "race",
        deliveryMode: "notify",
        unattended: true,
      });
      await cancelRaceReady;
      kernel.cancelTask(raceTask.id);
      releaseCancelRace();
      await kernel.waitForIdle();
      expect(kernel.store.getTaskOrThrow(raceTask.id).status).toBe("cancelled");
      expect(kernel.store.notifications.listOutbox(raceTask.id)).toHaveLength(1);

      // K-4: Parent sleeping for group B must NOT wake when group A finishes; wakes once on group B.
      const parent = kernel.store.createTask({
        sessionId: ses.id,
        title: "ParentAB",
        goal: "wait B",
        status: "sleeping",
      });
      kernel.store.updateTask(parent.id, {
        waitFor: { eventTypes: ["join_group.completed"], meta: { joinGroupId: "grp_B" } },
      });
      const childA = kernel.store.createTask({
        sessionId: ses.id,
        parentTaskId: parent.id,
        title: "ChildA",
        goal: "a",
        joinGroupId: "grp_A",
        deliveryMode: "join_all",
        status: "running",
      });
      const childB = kernel.store.createTask({
        sessionId: ses.id,
        parentTaskId: parent.id,
        title: "ChildB",
        goal: "b",
        joinGroupId: "grp_B",
        deliveryMode: "join_all",
        status: "running",
      });

      kernel.finishRun({ taskId: childA.id, status: "completed", summary: "A done" });
      await kernel.waitForIdle();
      // Group A finished, but parent is waiting on B -> MUST remain sleeping!
      expect(kernel.store.getTaskOrThrow(parent.id).status).toBe("sleeping");

      kernel.finishRun({ taskId: childB.id, status: "completed", summary: "B done" });
      await kernel.waitForIdle();
      // Group B finished -> parent woke once and completed!
      expect(kernel.store.getTaskOrThrow(parent.id).status).toBe("completed");
    } finally {
      await kernel.shutdown();
    }
  });

  it("delivers exact matched wake receipts to two same-session external tasks in reversed order (K-5)", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });

    let releaseBlocker!: () => void;
    let blockerStarted!: () => void;
    const blockerReady = new Promise<void>((r) => {
      blockerStarted = r;
    });

    const receivedByTask = new Map<string, unknown>();

    kernel.registerExecutor({
      kind: "builtin",
      start() {
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              blockerStarted();
              await new Promise<void>((r) => {
                releaseBlocker = r;
              });
              return { value: { status: "completed" as const }, done: true };
            },
          }),
        };
      },
      async cancel() {},
    });

    kernel.registerExecutor({
      kind: "a2a",
      start(ctx) {
        receivedByTask.set(ctx.task.title, ctx.wakeEvent?.payload ?? null);
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ value: { status: "completed" as const }, done: true }),
          }),
        };
      },
      async cancel() {},
    });

    kernel.boot();
    try {
      const ses = kernel.createSession();

      // Occupy the session lane with a blocker task.
      kernel.submitTask({ sessionId: ses.id, title: "Blocker", goal: "hold lane" });
      await blockerReady;

      // Two sleeping external tasks in the same session waiting on different remote IDs.
      const taskA = kernel.store.createTask({
        sessionId: ses.id,
        title: "ExtA",
        goal: "job A",
        executorKind: "a2a",
        status: "sleeping",
      });
      kernel.store.updateTask(taskA.id, {
        waitFor: { eventTypes: ["a2a.task.updated"], meta: { remoteTaskId: "rt_A" } },
      });

      const taskB = kernel.store.createTask({
        sessionId: ses.id,
        title: "ExtB",
        goal: "job B",
        executorKind: "a2a",
        status: "sleeping",
      });
      kernel.store.updateTask(taskB.id, {
        waitFor: { eventTypes: ["a2a.task.updated"], meta: { remoteTaskId: "rt_B" } },
      });

      // Completions arrive in reversed order (B first, then A) while the lane is still busy.
      kernel.submitInboxEvent({
        sessionId: ses.id,
        source: "trigger",
        eventType: "a2a.task.updated",
        dedupeKey: "wake_B",
        payload: { remoteTaskId: "rt_B", answer: "result-for-B" },
      });
      kernel.submitInboxEvent({
        sessionId: ses.id,
        source: "trigger",
        eventType: "a2a.task.updated",
        dedupeKey: "wake_A",
        payload: { remoteTaskId: "rt_A", answer: "result-for-A" },
      });

      releaseBlocker();
      await kernel.waitForIdle();

      expect(receivedByTask.get("ExtA")).toEqual({
        remoteTaskId: "rt_A",
        answer: "result-for-A",
      });
      expect(receivedByTask.get("ExtB")).toEqual({
        remoteTaskId: "rt_B",
        answer: "result-for-B",
      });
    } finally {
      await kernel.shutdown();
    }
  });

  it("reconciles sleeping parents on boot when last child crashed or already committed (K-6)", async () => {
    const dir = makeTemp();
    const db = openKernelDb(join(dir, "nango.db"));
    const store = new KernelStore(db, new BlobStore(join(dir, "blobs")));
    const ses = store.createSession({ activeAgentId: "supervisor" });

    // Case 1: Last child was still running when process crashed.
    const parent1 = store.createTask({
      sessionId: ses.id,
      title: "ParentCrashChild",
      goal: "join",
      status: "sleeping",
    });
    store.updateTask(parent1.id, {
      waitFor: { eventTypes: ["join_group.completed"], meta: { joinGroupId: "grp_crash" } },
    });
    const child1 = store.createTask({
      sessionId: ses.id,
      parentTaskId: parent1.id,
      title: "CrashedChild",
      goal: "work",
      joinGroupId: "grp_crash",
      deliveryMode: "join_all",
      status: "running",
    });
    store.createRun({ taskId: child1.id, executorKind: "builtin", agentId: "worker" });

    // Case 2: Last child already committed completed, but process died before waking parent.
    const parent2 = store.createTask({
      sessionId: ses.id,
      title: "ParentPostCommit",
      goal: "join",
      status: "sleeping",
    });
    store.updateTask(parent2.id, {
      waitFor: { eventTypes: ["join_group.completed"], meta: { joinGroupId: "grp_post" } },
    });
    store.createTask({
      sessionId: ses.id,
      parentTaskId: parent2.id,
      title: "DoneChild",
      goal: "work",
      joinGroupId: "grp_post",
      deliveryMode: "join_all",
      status: "completed",
    });

    // Running recoverOnBoot twice must be strictly idempotent.
    const r1 = recoverOnBoot(store);
    expect(r1.crashedTasks).toContain(child1.id);
    expect(r1.reconciledParents).toContain(parent1.id);
    expect(r1.reconciledParents).toContain(parent2.id);
    expect(store.getTaskOrThrow(parent1.id).status).toBe("queued");
    expect(store.getTaskOrThrow(parent2.id).status).toBe("queued");

    const r2 = recoverOnBoot(store);
    expect(r2.reconciledParents).toHaveLength(0);
    db.close();

    // Booting a kernel schedules both reconciled parents and completes them once.
    const wokenTitles: string[] = [];
    const kernel = new NangoKernel({ dataDir: dir });
    kernel.registerExecutor({
      kind: "builtin",
      start(ctx) {
        wokenTitles.push(ctx.task.title);
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ value: { status: "completed" as const }, done: true }),
          }),
        };
      },
      async cancel() {},
    });
    kernel.boot();
    try {
      await kernel.waitForIdle();
      expect(wokenTitles.sort()).toEqual(["ParentCrashChild", "ParentPostCommit"]);
      expect(kernel.store.getTaskOrThrow(parent1.id).status).toBe("completed");
      expect(kernel.store.getTaskOrThrow(parent2.id).status).toBe("completed");
    } finally {
      await kernel.shutdown();
    }
  });

  it("backfills INTERRUPTED_TOOL_RESULT on graceful shutdown for unmatched tool.call and avoids automatic reissue (K-7)", async () => {
    const dir = makeTemp();
    const k1 = new NangoKernel({ dataDir: dir });
    let toolDispatched!: () => void;
    const ready = new Promise<void>((r) => {
      toolDispatched = r;
    });

    k1.registerExecutor({
      kind: "builtin",
      start(ctx, signal) {
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              // Persist tool.call before side effect, then hang until graceful shutdown aborts.
              k1.store.appendRunEvent(ctx.run.id, 1, "tool.call", {
                toolCallId: "tc_write_graceful",
                toolName: "write_file",
                args: { path: "out.txt" },
              });
              toolDispatched();
              await new Promise<void>((res) => {
                if (signal.aborted) return res();
                signal.addEventListener("abort", () => res(), { once: true });
              });
              return { value: { status: "interrupted" as const }, done: true };
            },
          }),
        };
      },
      async cancel() {},
    });

    k1.boot();
    const ses = k1.createSession();
    const task = k1.submitTask({
      sessionId: ses.id,
      title: "WriteInterrupted",
      goal: "write file",
    });
    await ready;
    await k1.shutdown();

    // Reboot: task must NOT auto-run; it stays failed with backfilled INTERRUPTED_TOOL_RESULT.
    const k2 = new NangoKernel({ dataDir: dir });
    let attempt2Count = 0;
    let sawBackfillInHistory = false;
    k2.registerExecutor({
      kind: "builtin",
      start(ctx) {
        attempt2Count++;
        const events = k2.store.listTaskEvents(ctx.task.id);
        sawBackfillInHistory = events.some(
          (e) =>
            e.eventType === "tool.result" &&
            (e.payload as { toolCallId?: string; result?: { code?: string } }).toolCallId ===
              "tc_write_graceful" &&
            (e.payload as { result?: { code?: string } }).result?.code === "INTERRUPTED",
        );
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ value: { status: "completed" as const }, done: true }),
          }),
        };
      },
      async cancel() {},
    });
    k2.boot();
    try {
      await k2.waitForIdle();
      expect(attempt2Count).toBe(0);
      expect(k2.store.getTaskOrThrow(task.id).status).toBe("failed");
      expect(k2.store.getTaskOrThrow(task.id).error).toBe("interrupted_unknown_effect");

      // Explicit retry starts attempt 2 with the backfilled interruption visible in history.
      k2.retryTask(task.id);
      await k2.waitForIdle();
      expect(attempt2Count).toBe(1);
      expect(sawBackfillInHistory).toBe(true);
      expect(k2.store.getTaskOrThrow(task.id).status).toBe("completed");
    } finally {
      await k2.shutdown();
    }
  });
});
