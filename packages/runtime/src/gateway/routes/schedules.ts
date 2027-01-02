import { alphabeticCompare, type ScheduleConfig } from "@nango/shared";
import type { Hono } from "hono";
import { nextFireAt, validateTriggerSpec } from "../../triggers/schedule-trigger.js";
import { deleteScheduleConfig, saveScheduleConfig } from "../../workspace/writer.js";
import type { GatewayRouteContext } from "../server.js";

export function registerScheduleRoutes(app: Hono, ctx: GatewayRouteContext): void {
  app.get("/api/workspace/schedules", (c) => {
    const snap = ctx.workspace.getSnapshot();
    const states = new Map(
      ctx.kernel.store.schedules.listScheduleStates().map((s) => [s.scheduleId, s]),
    );
    const items = [...snap.schedules.values()]
      .sort((a, b) => alphabeticCompare(a.name, b.name))
      .map((s) => {
        const st = states.get(s.id);
        return {
          ...s,
          lastFiredAt: st?.lastFiredAt ?? null,
          lastTaskId: st?.lastTaskId ?? null,
          lastError: st?.lastError ?? null,
          nextRunAt: nextFireAt(s, st?.lastFiredAt)?.toISOString() ?? null,
        };
      });
    return c.json({ items });
  });

  app.put("/api/workspace/schedules/:id", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Partial<
      Omit<ScheduleConfig, "id">
    > | null;
    if (!body || typeof body !== "object") {
      return c.json({ code: "INVALID_STATE", error: "JSON object required" }, 400);
    }
    const id = c.req.param("id");
    const prev = ctx.workspace.getSnapshot().schedules.get(id);
    const isExisting = prev !== undefined;
    const effectiveTargetType = body.targetType ?? prev?.targetType ?? "agent";
    if (
      (effectiveTargetType === "codeflow" || effectiveTargetType === "test_suite") &&
      !ctx.kernel.hasExecutor(effectiveTargetType)
    ) {
      return c.json(
        {
          code: "INVALID_STATE",
          error: `Unsupported schedule targetType '${effectiveTargetType}': no executor registered`,
        },
        400,
      );
    }
    if (body.startAt) {
      const check = validateTriggerSpec({
        startAt: body.startAt,
        endAt: body.endAt ?? null,
        intervalValue: body.intervalValue ?? null,
        intervalUnit: body.intervalUnit ?? null,
        timezone: body.timezone,
        allowPastOneShot: isExisting,
      });
      if (!check.ok) return c.json({ code: "INVALID_STATE", error: check.error }, 400);
    }
    const saved = saveScheduleConfig(ctx.workspace.rootDir, id, {
      ...body,
      ownerUserId: body.ownerUserId ?? ctx.getRequestUserId(c),
    });
    ctx.workspace.reload();
    const timingChanged =
      prev !== undefined &&
      (prev.startAt !== saved.startAt ||
        (prev.endAt ?? null) !== (saved.endAt ?? null) ||
        (prev.intervalValue ?? null) !== (saved.intervalValue ?? null) ||
        (prev.intervalUnit ?? null) !== (saved.intervalUnit ?? null) ||
        prev.timezone !== saved.timezone);
    if (saved.enabled && (timingChanged || (prev !== undefined && !prev.enabled))) {
      ctx.kernel.store.schedules.upsertScheduleState({
        scheduleId: id,
        lastFiredAt: null,
        lastError: null,
      });
    }
    const st = ctx.kernel.store.schedules.getScheduleState(id);
    return c.json({
      item: {
        ...saved,
        lastFiredAt: st?.lastFiredAt ?? null,
        lastTaskId: st?.lastTaskId ?? null,
        lastError: st?.lastError ?? null,
        nextRunAt: nextFireAt(saved, st?.lastFiredAt)?.toISOString() ?? null,
      },
    });
  });

  app.delete("/api/workspace/schedules/:id", (c) => {
    const id = c.req.param("id");
    deleteScheduleConfig(ctx.workspace.rootDir, id);
    ctx.kernel.store.schedules.deleteScheduleState(id);
    ctx.workspace.reload();
    return c.json({ ok: true });
  });

  app.post("/api/workspace/schedules/:id/run", (c) => {
    if (!ctx.scheduleTrigger) {
      return c.json({ code: "INVALID_STATE", error: "Schedule trigger unavailable" }, 503);
    }
    const task = ctx.scheduleTrigger.triggerNow(c.req.param("id"), ctx.getRequestUserId(c));
    return c.json({ task });
  });

  app.get("/api/workspace/schedules/:id/runs", (c) => {
    const id = c.req.param("id");
    // Shared schedules expose full execution history to all equal-rights team members.
    const tasks = ctx.kernel.store.listTasks({ scheduleId: id }).reverse().slice(0, 50);
    const items = tasks.map((task) => ({
      task,
      runs: ctx.kernel.store.listRuns({ taskId: task.id }),
      pendingInteractions: ctx.kernel.store.listInteractions({
        taskId: task.id,
        status: "pending",
      }),
    }));
    return c.json({ items });
  });
}
