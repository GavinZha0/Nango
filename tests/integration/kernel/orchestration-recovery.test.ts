import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DataDirLock } from "../../../packages/kernel/src/index.js";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "nango-kernel-int-"));
  tempDirs.push(d);
  return d;
};

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface WorkerClient {
  proc: ChildProcess;
  events: Array<Record<string, unknown>>;
  call(op: string, payload?: Record<string, unknown>): Promise<Record<string, unknown>>;
  waitForEvent(name: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  killHard(): Promise<void>;
}

function startWorker(dataDir: string, phase: "1" | "2"): WorkerClient {
  const workerPath = resolve("tests/integration/kernel/crash-recovery.worker.ts");
  const proc = spawn(process.execPath, ["--import", "tsx", workerPath, dataDir], {
    env: { ...process.env, NANGO_WORKER_PHASE: phase },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const events: Array<Record<string, unknown>> = [];
  const stderrLines: string[] = [];
  const pending = new Map<string, (msg: Record<string, unknown>) => void>();
  const waiters = new Map<string, Array<(msg: Record<string, unknown>) => void>>();
  let seq = 0;

  proc.stderr?.on("data", (buf: Buffer) => stderrLines.push(buf.toString()));

  const rl = createInterface({ input: proc.stdout! });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    const msg = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof msg.id === "string" && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    } else if (typeof msg.event === "string") {
      events.push(msg);
      const list = waiters.get(msg.event);
      if (list) {
        waiters.delete(msg.event);
        for (const fn of list) fn(msg);
      }
    }
  });

  return {
    proc,
    events,
    call(op, payload) {
      const id = `c${++seq}`;
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`Worker RPC timeout: ${op}`)), 15_000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          if (msg.ok) res(msg);
          else rej(new Error(String(msg.error ?? `Worker op failed: ${op}`)));
        });
        proc.stdin!.write(JSON.stringify({ id, op, payload }) + "\n");
      });
    },
    waitForEvent(name, timeoutMs = 10_000) {
      const existing = events.find((e) => e.event === name);
      if (existing) return Promise.resolve(existing);
      return new Promise((res, rej) => {
        const timer = setTimeout(
          () =>
            rej(
              new Error(`Timed out waiting for event: ${name}\nstderr:\n${stderrLines.join("")}`),
            ),
          timeoutMs,
        );
        const list = waiters.get(name) ?? [];
        list.push((msg) => {
          clearTimeout(timer);
          res(msg);
        });
        waiters.set(name, list);
      });
    },
    async killHard() {
      await new Promise<void>((res) => {
        if (proc.exitCode !== null) return res();
        proc.once("exit", () => res());
        proc.kill("SIGKILL");
      });
    },
  };
}

describe("Kernel orchestration & crash recovery (real child process SIGKILL)", () => {
  it("runs Plan-Execute, parallel fan-out, HITL approval, SIGKILL crash recovery, join_all single-wake, steering, and supervisor handoff", async () => {
    const dataDir = makeTemp();

    // --- Process 1 ---
    const w1 = startWorker(dataDir, "1");
    await w1.waitForEvent("booted");

    // K-1: While Process 1 owns dataDir, another process cannot acquire the exclusive lock.
    expect(() => DataDirLock.acquire(dataDir)).toThrow(/already owned/);

    // 1. Plan-Execute generates 3-step plan and suspends on plan_confirm.
    const submit = await w1.call("submit_plan");
    const board1 = submit.board as Array<{
      task: { status: string; plan: unknown[] | null };
      pendingInteractions: Array<{ kind: string }>;
    }>;
    expect(board1[0]?.task.status).toBe("waiting_interaction");
    expect(board1[0]?.task.plan).toHaveLength(3);
    expect(board1[0]?.pendingInteractions[0]?.kind).toBe("plan_confirm");

    // 2. Approve plan -> spawns 3 parallel child tasks; B hits approval, C hangs inside slow_scan.
    const slowStarted = w1.waitForEvent("slow_tool_started");
    const approved = await w1.call("approve_plan");
    await slowStarted;

    const board2 = approved.board as Array<{
      task: { title: string; status: string };
      pendingInteractions: Array<{ kind: string }>;
    }>;
    expect(board2.find((b) => b.task.title === "Analyze B")?.pendingInteractions[0]?.kind).toBe(
      "approval",
    );

    // 3. REAL SIGKILL mid-flight while C is running and B is awaiting approval!
    await w1.killHard();

    // --- Process 2 (fresh restart on exact same SQLite DB) ---
    const w2 = startWorker(dataDir, "2");
    try {
      const boot2 = await w2.waitForEvent("booted");
      const recovery = boot2.recovery as {
        recoveredRuns: string[];
        crashedTasks: string[];
        backfilledToolCalls: number;
        preservedInteractions: number;
      };

      // 4. Verify crash recovery: pending approval survived intact; interrupted C marked failed and backfilled.
      expect(recovery.preservedInteractions).toBe(1);
      expect(recovery.crashedTasks.length).toBeGreaterThanOrEqual(1);
      expect(recovery.backfilledToolCalls).toBe(1);

      // 5. Approve B's write tool & retry crashed C -> B's frozen write tool actually executes -> join_all wakes Supervisor ONCE.
      const resumed = await w2.call("approve_and_retry_all");
      expect(resumed.publishReportCalls).toEqual(["B"]);
      const joinEvents = resumed.inbox as Array<{ eventType: string }>;
      expect(joinEvents).toHaveLength(1);

      const boardFinal = resumed.board as Array<{
        task: { title: string; status: string; outcomeSummary: string | null };
        runs: Array<{
          status: string;
          usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null;
        }>;
      }>;
      const supervisorRow = boardFinal.find((b) => b.task.title === "Analyze A, B, C");
      expect(supervisorRow?.task.status).toBe("completed");
      expect(supervisorRow?.task.outcomeSummary).toContain("FINAL_REPORT");
      // Verify usage is not double-counted (single 10+5=15 step on the completed run of Analyze A).
      const childARow = boardFinal.find((b) => b.task.title === "Analyze A");
      expect(childARow?.runs.find((r) => r.status === "completed")?.usage?.totalTokens).toBe(15);

      const notifications = resumed.notifications as unknown[];
      expect(notifications.length).toBeGreaterThanOrEqual(1);

      // 6. Supervisor handoff switches session.activeAgentId.
      const routed = await w2.call("supervisor_handoff");
      expect((routed.session as { activeAgentId: string }).activeAgentId).toBe("sql-expert");
      expect((routed.task as { outcomeSummary: string }).outcomeSummary).toBe(
        "HANDOFF_TO_SQL_EXPERT_OK",
      );

      // 7. Mid-run Steering injects redirect at next step boundary.
      const steered = await w2.call("steering_check");
      const steeredTask = steered.task as {
        status: string;
        error: string | null;
        outcomeSummary: string | null;
      };
      expect(steeredTask, JSON.stringify(steeredTask)).toMatchObject({
        status: "completed",
        outcomeSummary: "STEERED_OK",
      });
    } finally {
      await w2.call("shutdown").catch(() => w2.killHard());
    }
  });
});
