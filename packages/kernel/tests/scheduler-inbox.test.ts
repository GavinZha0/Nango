import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BlobStore,
  InboxManager,
  KernelStore,
  LaneScheduler,
  OutboxDispatcher,
  formatInboxAsData,
  openKernelDb,
} from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-sched-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("LaneScheduler, InboxManager & OutboxDispatcher", () => {
  it("serializes same-session tasks strictly FIFO and enforces global concurrency cap", async () => {
    const scheduler = new LaneScheduler(2);
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;

    const job = (label: string, ms: number) => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(`start:${label}`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`end:${label}`);
      active--;
    };

    scheduler.enqueue("s1", "t1", job("s1-1", 40));
    scheduler.enqueue("s1", "t2", job("s1-2", 10));
    scheduler.enqueue("s2", "t3", job("s2-1", 30));
    scheduler.enqueue("s3", "t4", job("s3-1", 20));
    await scheduler.waitForIdle();

    expect(maxActive).toBeLessThanOrEqual(2);
    expect(order.indexOf("end:s1-1")).toBeLessThan(order.indexOf("start:s1-2"));

    // Duplicate taskId enqueue is ignored while already queued.
    let releaseFirst!: () => void;
    const gate = new Promise<void>((res) => {
      releaseFirst = res;
    });
    let dupRuns = 0;
    scheduler.enqueue("s_dup", "t_hold", async () => {
      await gate;
    });
    scheduler.enqueue("s_dup", "t_dup", async () => {
      dupRuns++;
    });
    scheduler.enqueue("s_dup", "t_dup", async () => {
      dupRuns++;
    });
    expect(scheduler.getQueuedCount()).toBe(1);
    releaseFirst();
    await scheduler.waitForIdle();
    expect(dupRuns).toBe(1);
  });

  it("enforces per-user concurrency fairness so one user cannot starve another", async () => {
    const scheduler = new LaneScheduler(2, 1);
    let releaseA1!: () => void;
    const gateA1 = new Promise<void>((res) => {
      releaseA1 = res;
    });
    const started: string[] = [];

    scheduler.enqueue(
      "sa1",
      "ta1",
      async () => {
        started.push("alice-1");
        await gateA1;
      },
      "alice",
    );
    scheduler.enqueue(
      "sa2",
      "ta2",
      async () => {
        started.push("alice-2");
      },
      "alice",
    );
    scheduler.enqueue(
      "sb1",
      "tb1",
      async () => {
        started.push("bob-1");
      },
      "bob",
    );

    // Wait one microtask tick: bob-1 runs on slot 2 while alice-2 waits behind alice-1's per-user cap.
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toContain("alice-1");
    expect(started).toContain("bob-1");
    expect(started).not.toContain("alice-2");

    releaseA1();
    await scheduler.waitForIdle();
    expect(started).toContain("alice-2");
  });

  it("deduplicates inbox events, frames as untrusted data, wakes wait_for, and fires join_all once", async () => {
    const dir = makeTemp();
    const db = openKernelDb(join(dir, "nango.db"));
    const store = new KernelStore(db, new BlobStore(join(dir, "blobs")));
    const inbox = new InboxManager(store);

    const ses = store.createSession({ activeAgentId: "supervisor" });
    const parent = store.createTask({
      sessionId: ses.id,
      title: "Parent",
      goal: "p",
      status: "sleeping",
    });
    store.updateTask(parent.id, { waitFor: { eventTypes: ["join_group.completed"] } });

    // Dedupe
    const a = inbox.enqueue({
      sessionId: ses.id,
      source: "trigger",
      eventType: "ci",
      dedupeKey: "k1",
      payload: { ok: true },
    });
    const b = inbox.enqueue({
      sessionId: ses.id,
      source: "trigger",
      eventType: "ci",
      dedupeKey: "k1",
      payload: { ok: false },
    });
    expect(a.inserted).toBe(true);
    expect(b.inserted).toBe(false);

    const framed = formatInboxAsData([a.record]);
    expect(framed.notice).toMatch(/UNTRUSTED EXTERNAL DATA/i);

    // Join group: 2 children; wake emits EXACTLY ONCE when both are terminal.
    const c1 = store.createTask({
      sessionId: ses.id,
      parentTaskId: parent.id,
      title: "C1",
      goal: "1",
      joinGroupId: "g1",
      deliveryMode: "join_all",
      status: "completed",
    });
    const c2 = store.createTask({
      sessionId: ses.id,
      parentTaskId: parent.id,
      title: "C2",
      goal: "2",
      joinGroupId: "g1",
      deliveryMode: "join_all",
      status: "running",
    });
    expect(c1.status).toBe("completed");
    expect(inbox.checkJoinGroupCompletion("g1").completed).toBe(false);

    store.updateTask(c2.id, { status: "completed" });
    const first = inbox.checkJoinGroupCompletion("g1");
    const second = inbox.checkJoinGroupCompletion("g1");
    expect(first.completed && first.emitted).toBe(true);
    expect(second.completed && second.emitted).toBe(false);

    // Single-child retry creates a new attemptNo -> emits a fresh join_group.completed wake once.
    store.createRun({ taskId: c2.id, executorKind: "builtin", agentId: "supervisor" });
    const afterRetry = inbox.checkJoinGroupCompletion("g1");
    const afterRetryDup = inbox.checkJoinGroupCompletion("g1");
    expect(afterRetry.completed && afterRetry.emitted).toBe(true);
    expect(afterRetryDup.completed && afterRetryDup.emitted).toBe(false);

    // Timeout wake
    const sleeper = store.createTask({
      sessionId: ses.id,
      title: "Sleep",
      goal: "w",
      status: "sleeping",
    });
    store.updateTask(sleeper.id, {
      waitFor: { eventTypes: ["never"], timeoutAt: "2020-01-01T00:00:00.000Z" },
    });
    const woken = inbox.checkTimeouts("2026-01-01T00:00:00.000Z");
    expect(woken.map((t) => t.id)).toEqual([sleeper.id]);

    // Outbox retry
    const outbox = new OutboxDispatcher(store, 2);
    store.enqueueOutbox(parent.id, "desktop", { title: "hi" });
    let tries = 0;
    outbox.register({
      id: "desktop",
      async send() {
        tries++;
        if (tries === 1) throw new Error("transient");
      },
    });
    expect((await outbox.flush()).failed).toBe(1);
    const pending = store.notifications.listOutbox(parent.id)[0]!;
    expect(pending.status).toBe("pending");
    expect(pending.attempts).toBe(1);

    db.close();
  });
});
