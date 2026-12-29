import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NangoKernel } from "@nango/kernel";
import type { ScheduleConfig, ToolExecContext } from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  ScheduleToolProvider,
  ScheduleTrigger,
  addInterval,
  ensureWorkspaceScaffold,
  loadWorkspaceSnapshot,
  nextFireAt,
  saveScheduleConfig,
  validateTriggerSpec,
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

function makeCtx(agentId = "supervisor"): ToolExecContext {
  return {
    sessionId: "ses_1",
    userId: "local",
    taskId: "tsk_1",
    runId: "run_1",
    agentId,
    workingDir: null,
    unattended: false,
    signal: new AbortController().signal,
  };
}

describe("ScheduleTrigger, DST calendar math, overlap guard, and ScheduleToolProvider", () => {
  it("handles month-end clamping and DST spring-forward/fall-back without drift", () => {
    // Jan 31 + 1 month -> Feb 28 (non-leap year 2026) and Feb 29 (leap year 2028)
    const jan31 = new Date("2026-01-31T09:00:00Z");
    expect(addInterval(jan31, 1, "month", "UTC").toISOString()).toBe("2026-02-28T09:00:00.000Z");
    const jan31Leap = new Date("2028-01-31T09:00:00Z");
    expect(addInterval(jan31Leap, 1, "month", "UTC").toISOString()).toBe(
      "2028-02-29T09:00:00.000Z",
    );

    // DST spring-forward in America/New_York (2026-03-08 02:00 EST -> 03:00 EDT):
    // 09:00 EST (14:00Z) + 1 day -> 09:00 EDT (13:00Z)
    const beforeDst = new Date("2026-03-07T14:00:00Z");
    expect(addInterval(beforeDst, 1, "day", "America/New_York").toISOString()).toBe(
      "2026-03-08T13:00:00.000Z",
    );

    // Misfire grace: downtime skips old cycles instead of causing a backfill storm
    const oldStart = "2026-01-01T00:00:00.000Z";
    const now = new Date("2026-01-10T12:00:00.000Z");
    const next = nextFireAt(
      {
        enabled: true,
        startAt: oldStart,
        endAt: null,
        intervalValue: 1,
        intervalUnit: "hour",
        timezone: "UTC",
      },
      null,
      now,
    );
    expect(next?.toISOString()).toBe("2026-01-10T12:00:00.000Z");

    // Rescheduled one-shot: moving startAt after lastFiredAt re-arms it; keeping same/earlier stays completed.
    expect(
      nextFireAt(
        { enabled: true, startAt: "2026-05-01T12:00:00.000Z", timezone: "UTC" },
        "2026-05-01T10:00:00.000Z",
        new Date("2026-05-01T11:00:00.000Z"),
      )?.toISOString(),
    ).toBe("2026-05-01T12:00:00.000Z");
    expect(
      nextFireAt(
        { enabled: true, startAt: "2026-05-01T10:00:00.000Z", timezone: "UTC" },
        "2026-05-01T10:00:00.000Z",
        new Date("2026-05-01T10:01:00.000Z"),
      ),
    ).toBeNull();

    expect(
      validateTriggerSpec({
        startAt: "2027-01-01T00:00:00Z",
        intervalValue: 1,
        intervalUnit: null,
        timezone: "UTC",
      }).ok,
    ).toBe(false);
    expect(
      validateTriggerSpec({
        startAt: "2027-01-01T00:00:00Z",
        timezone: "Not/A_Zone",
      }).ok,
    ).toBe(false);
  });

  it("fires scheduled tasks with scheduleId, skips overlapping runs, and supports triggerNow", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({ dataDir: dir });
    let holdResolve!: () => void;
    let runCount = 0;

    kernel.registerExecutor({
      kind: "builtin",
      async *start(ctx) {
        runCount++;
        if (runCount === 1) {
          await new Promise<void>((r) => {
            holdResolve = r;
          });
        }
        yield {
          type: "text.message",
          runId: ctx.run.id,
          taskId: ctx.task.id,
          sessionId: ctx.sessionId,
          userId: ctx.userId,
          stepNo: 1,
          seq: 1,
          timestamp: new Date().toISOString(),
          payload: { role: "assistant", text: "Digest ready" },
        };
      },
      async cancel() {},
    });
    kernel.boot();

    const sched: ScheduleConfig = {
      id: "hourly-check",
      name: "Hourly Check",
      enabled: true,
      targetType: "agent",
      targetId: "supervisor",
      goal: "Check status",
      startAt: "2026-06-01T10:00:00.000Z",
      endAt: null,
      intervalValue: 1,
      intervalUnit: "hour",
      timezone: "UTC",
    };

    const trigger = new ScheduleTrigger({
      kernel,
      getSchedules: () => [sched],
      resolveTarget: (s) => ({
        agentId: s.targetId,
        executorKind: "builtin",
        strategy: "react",
        approvalMode: null,
        approvalModeSource: null,
      }),
    });

    // First fire at 10:00 -> creates task with scheduleId & unattended=true
    const fired1 = await trigger.tick(new Date("2026-06-01T10:00:05.000Z"));
    expect(fired1).toHaveLength(1);
    expect(fired1[0]!.scheduleId).toBe("hourly-check");
    expect(fired1[0]!.unattended).toBe(true);

    // Second fire at 11:00 while first task is still running -> skipped by overlap guard
    const fired2 = await trigger.tick(new Date("2026-06-01T11:00:05.000Z"));
    expect(fired2).toHaveLength(0);
    expect(kernel.store.schedules.getScheduleState("hourly-check")?.lastError).toMatch(
      /Skipped overlap/,
    );

    // Complete first task -> triggerNow succeeds and shows up in schedule history
    holdResolve();
    await kernel.waitForIdle();
    const manual = trigger.triggerNow("hourly-check");
    await kernel.waitForIdle();
    expect(manual.scheduleId).toBe("hourly-check");
    expect(kernel.store.listTasks({ scheduleId: "hourly-check" })).toHaveLength(2);
    // Internal sessions must not pollute chat history list
    expect(kernel.store.listSessions(50, { kind: "chat" })).toHaveLength(0);

    await kernel.shutdown();
  });

  it("supports CRUD via ScheduleToolProvider and persists to config/schedules.yaml", async () => {
    const rootDir = makeTemp();
    ensureWorkspaceScaffold(rootDir);
    const dataDir = makeTemp();
    const kernel = new NangoKernel({ dataDir });
    let snap = loadWorkspaceSnapshot(rootDir);

    const provider = new ScheduleToolProvider({
      rootDir,
      getSchedules: () => snap.schedules,
      getScheduleState: (id) => kernel.store.schedules.getScheduleState(id),
      resetScheduleState: (id) =>
        kernel.store.schedules.upsertScheduleState({
          scheduleId: id,
          lastFiredAt: null,
          lastError: null,
        }),
      deleteScheduleState: (id) => kernel.store.schedules.deleteScheduleState(id),
      onChanged: () => {
        snap = loadWorkspaceSnapshot(rootDir);
      },
    });

    const supTools = await provider.listTools({
      agentId: "supervisor",
      userId: "local",
      allowWrites: true,
    });
    expect(supTools.map((t) => t.name)).toEqual([
      "list_schedules",
      "create_schedule",
      "update_schedule",
      "delete_schedule",
    ]);

    const ctx = makeCtx("supervisor");
    const created = (await provider.invoke(
      "create_schedule",
      {
        name: "Daily Briefing",
        targetId: "supervisor",
        goal: "Summarize updates",
        startAt: "2027-01-01T09:00:00.000Z",
        intervalValue: 1,
        intervalUnit: "day",
        timezone: "Asia/Shanghai",
      },
      ctx,
    )) as { ok: boolean; schedule: ScheduleConfig };
    expect(created.ok).toBe(true);
    expect(snap.schedules.has(created.schedule.id)).toBe(true);

    // Rescheduling via update_schedule resets stale lastFiredAt/lastError to re-arm the schedule.
    kernel.store.schedules.upsertScheduleState({
      scheduleId: created.schedule.id,
      lastFiredAt: "2027-01-01T09:00:00.000Z",
      lastError: "previous error",
    });
    await provider.invoke(
      "update_schedule",
      { id: created.schedule.id, startAt: "2027-01-02T10:00:00.000Z" },
      ctx,
    );
    const rearmed = kernel.store.schedules.getScheduleState(created.schedule.id);
    expect(rearmed?.lastFiredAt).toBeNull();
    expect(rearmed?.lastError).toBeNull();

    // Missing executor marks task failed cleanly instead of hanging in queued.
    kernel.boot();
    const ses = kernel.createSession();
    const badTask = kernel.submitTask({
      sessionId: ses.id,
      title: "Unregistered workflow",
      goal: "Run",
      executorKind: "workflow",
    });
    await kernel.waitForIdle();
    expect(kernel.store.getTaskOrThrow(badTask.id).status).toBe("failed");

    // Also verify direct YAML writer roundtrip
    saveScheduleConfig(rootDir, created.schedule.id, { ...created.schedule, enabled: false });
    snap = loadWorkspaceSnapshot(rootDir);
    expect(snap.schedules.get(created.schedule.id)?.enabled).toBe(false);

    await provider.invoke("delete_schedule", { id: created.schedule.id }, ctx);
    expect(snap.schedules.has(created.schedule.id)).toBe(false);
    await kernel.shutdown();
  });
});
