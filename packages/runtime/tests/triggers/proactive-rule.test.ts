import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NangoKernel } from "@nango/kernel";
import { afterEach, describe, expect, it } from "vitest";
import { ProactiveRuleEngine } from "../../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "nango-proactive-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("ProactiveRuleEngine", () => {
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
