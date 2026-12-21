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

  it("cancels pending interactions when cancelling a task", () => {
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
    kernel.db.close();
  });
});
