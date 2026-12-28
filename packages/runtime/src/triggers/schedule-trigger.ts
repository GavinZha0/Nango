// Cron-free DST-safe ScheduleTrigger with anchor stepping, overlap skip, and misfire protection.
import type { NangoKernel } from "@nango/kernel";
import {
  DEFAULT_USER_ID,
  NangoError,
  isTerminalTaskStatus,
  type ScheduleConfig,
  type ScheduleIntervalUnit,
  type TaskRecord,
} from "@nango/shared";
import type { ResolvedSubmissionTarget } from "../harness/target-resolver.js";

const VALID_UNITS: readonly ScheduleIntervalUnit[] = ["minute", "hour", "day", "week", "month"];
const IANA_TIMEZONES: ReadonlySet<string> = new Set(Intl.supportedValuesOf("timeZone"));
const MISFIRE_GRACE_MS = 5 * 60_000;
const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

export function isValidTimezone(tz: string): boolean {
  return tz === "UTC" || IANA_TIMEZONES.has(tz);
}

interface WallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function getDateTimeParts(date: Date, timezone: string): WallParts {
  let fmt = FORMATTER_CACHE.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    if (FORMATTER_CACHE.size < 64) FORMATTER_CACHE.set(timezone, fmt);
  }
  const map: Record<string, number> = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== "literal") map[part.type] = Number(part.value);
  }
  return {
    year: map.year!,
    month: map.month!,
    day: map.day!,
    hour: map.hour === 24 ? 0 : map.hour!,
    minute: map.minute!,
    second: map.second!,
  };
}

function tzOffsetMs(utcDate: Date, timezone: string): number {
  const p = getDateTimeParts(utcDate, timezone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(utcDate.getTime() / 1000) * 1000;
}

// Reassemble wall-clock parts into UTC using two-pass offset probing across DST boundaries.
function composeDate(parts: WallParts, timezone: string): Date {
  const naiveUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  const off1 = tzOffsetMs(new Date(naiveUtc), timezone);
  const pass1 = naiveUtc - off1;
  const off2 = tzOffsetMs(new Date(pass1), timezone);
  return new Date(naiveUtc - off2);
}

function daysInMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

export function validateTriggerSpec(spec: {
  startAt: string;
  endAt?: string | null;
  intervalValue?: number | null;
  intervalUnit?: ScheduleIntervalUnit | null;
  timezone?: string;
  allowPastOneShot?: boolean;
}): { ok: true } | { ok: false; error: string } {
  if (spec.timezone && !isValidTimezone(spec.timezone)) {
    return { ok: false, error: `Invalid IANA timezone: '${spec.timezone}'.` };
  }
  const start = new Date(spec.startAt);
  if (Number.isNaN(start.getTime())) {
    return { ok: false, error: "startAt is not a valid ISO timestamp." };
  }
  const haveValue = spec.intervalValue != null;
  const haveUnit = spec.intervalUnit != null;
  if (haveValue !== haveUnit) {
    return { ok: false, error: "intervalValue and intervalUnit must be set together." };
  }
  if (haveValue) {
    if (!Number.isInteger(spec.intervalValue) || spec.intervalValue! <= 0) {
      return { ok: false, error: "intervalValue must be a positive integer." };
    }
    if (!VALID_UNITS.includes(spec.intervalUnit!)) {
      return { ok: false, error: `intervalUnit must be one of: ${VALID_UNITS.join(", ")}.` };
    }
  } else if (!spec.allowPastOneShot && start.getTime() < Date.now() - 5_000) {
    return { ok: false, error: "One-shot startAt must be in the future." };
  }
  if (spec.endAt) {
    const end = new Date(spec.endAt);
    if (Number.isNaN(end.getTime())) return { ok: false, error: "endAt is invalid." };
    if (end.getTime() <= start.getTime())
      return { ok: false, error: "endAt must be after startAt." };
    if (!haveValue) return { ok: false, error: "endAt requires a repeat interval." };
  }
  return { ok: true };
}

export function addInterval(
  base: Date,
  value: number,
  unit: ScheduleIntervalUnit,
  timezone: string,
): Date {
  if (unit === "minute") return new Date(base.getTime() + value * 60_000);
  if (unit === "hour") return new Date(base.getTime() + value * 3_600_000);

  const p = getDateTimeParts(base, timezone);
  if (unit === "day" || unit === "week") {
    const addDays = unit === "week" ? value * 7 : value;
    const shifted = new Date(Date.UTC(p.year, p.month - 1, p.day + addDays));
    return composeDate(
      {
        year: shifted.getUTCFullYear(),
        month: shifted.getUTCMonth() + 1,
        day: shifted.getUTCDate(),
        hour: p.hour,
        minute: p.minute,
        second: p.second,
      },
      timezone,
    );
  }

  // Month stepping with month-end clamping (Jan 31 + 1 month -> Feb 28/29).
  const totalMonths = p.year * 12 + (p.month - 1) + value;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;
  const clampedDay = Math.min(p.day, daysInMonth(targetYear, targetMonth));
  return composeDate(
    {
      year: targetYear,
      month: targetMonth,
      day: clampedDay,
      hour: p.hour,
      minute: p.minute,
      second: p.second,
    },
    timezone,
  );
}

export function nextFireAt(
  schedule: Pick<
    ScheduleConfig,
    "enabled" | "startAt" | "endAt" | "intervalValue" | "intervalUnit" | "timezone"
  >,
  lastFiredAt?: string | null,
  now = new Date(),
): Date | null {
  if (!schedule.enabled) return null;
  const start = new Date(schedule.startAt);
  if (Number.isNaN(start.getTime())) return null;
  const end = schedule.endAt ? new Date(schedule.endAt) : null;
  const tz = isValidTimezone(schedule.timezone) ? schedule.timezone : "UTC";

  // One-shot schedule
  if (!schedule.intervalValue || !schedule.intervalUnit) {
    if (lastFiredAt) {
      const lastFiredMs = Date.parse(lastFiredAt);
      if (!Number.isNaN(lastFiredMs) && lastFiredMs >= start.getTime()) return null;
    }
    if (start.getTime() < now.getTime() - MISFIRE_GRACE_MS) return null;
    return start;
  }

  // Recurring schedule: step from original startAt anchor without backfill storms.
  const floorMs = Math.max(
    lastFiredAt ? Date.parse(lastFiredAt) : -Infinity,
    now.getTime() - MISFIRE_GRACE_MS,
  );
  if (start.getTime() > floorMs) {
    return end && start.getTime() > end.getTime() ? null : start;
  }

  const unit = schedule.intervalUnit;
  const val = schedule.intervalValue;
  const approxUnitMs =
    unit === "minute"
      ? 60_000
      : unit === "hour"
        ? 3_600_000
        : unit === "day"
          ? 86_400_000
          : unit === "week"
            ? 7 * 86_400_000
            : 28 * 86_400_000;
  let step = Math.max(1, Math.floor((floorMs - start.getTime()) / (val * approxUnitMs)));
  let candidate = addInterval(start, step * val, unit, tz);
  while (candidate.getTime() > floorMs && step > 1) {
    const prev = addInterval(start, (step - 1) * val, unit, tz);
    if (prev.getTime() > floorMs) {
      step--;
      candidate = prev;
    } else {
      break;
    }
  }
  while (candidate.getTime() <= floorMs) {
    step++;
    candidate = addInterval(start, step * val, unit, tz);
  }
  if (end && candidate.getTime() > end.getTime()) return null;
  return candidate;
}

export interface ScheduleTriggerOptions {
  kernel: NangoKernel;
  getSchedules: () => ScheduleConfig[];
  resolveTarget?: (sched: ScheduleConfig) => ResolvedSubmissionTarget;
  tickIntervalMs?: number;
}

export class ScheduleTrigger {
  private readonly kernel: NangoKernel;
  private readonly getSchedules: () => ScheduleConfig[];
  private readonly resolveTarget?: (sched: ScheduleConfig) => ResolvedSubmissionTarget;
  private readonly tickIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(opts: ScheduleTriggerOptions) {
    this.kernel = opts.kernel;
    this.getSchedules = opts.getSchedules;
    this.resolveTarget = opts.resolveTarget;
    this.tickIntervalMs = opts.tickIntervalMs ?? 5_000;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now = new Date()): Promise<TaskRecord[]> {
    if (this.ticking) return [];
    this.ticking = true;
    const triggered: TaskRecord[] = [];
    try {
      for (const sched of this.getSchedules()) {
        if (!sched.enabled) continue;
        const state = this.kernel.store.getScheduleState(sched.id);
        const due = nextFireAt(sched, state?.lastFiredAt, now);
        if (!due || due.getTime() > now.getTime()) continue;

        // Overlap guard: skip this tick if the previous scheduled task is still active.
        if (state?.lastTaskId) {
          const prevTask = this.kernel.store.getTask(state.lastTaskId);
          if (prevTask && !isTerminalTaskStatus(prevTask.status)) {
            this.kernel.store.upsertScheduleState({
              scheduleId: sched.id,
              lastFiredAt: due.toISOString(),
              lastError: `Skipped overlap: previous task ${prevTask.id} still ${prevTask.status}`,
            });
            continue;
          }
        }

        const task = this.dispatchSchedule(sched, due.toISOString(), sched.ownerUserId);
        if (task) triggered.push(task);
      }
      return triggered;
    } finally {
      this.ticking = false;
    }
  }

  triggerNow(scheduleId: string, userId?: string): TaskRecord {
    const sched = this.getSchedules().find((s) => s.id === scheduleId);
    if (!sched) throw new NangoError("NOT_FOUND", `Schedule not found: '${scheduleId}'`);
    const task = this.dispatchSchedule(sched, null, userId ?? sched.ownerUserId);
    if (!task) throw new NangoError("INTERNAL", `Failed to dispatch schedule '${scheduleId}'`);
    return task;
  }

  private dispatchSchedule(
    sched: ScheduleConfig,
    scheduledFireIso: string | null,
    userId?: string,
  ): TaskRecord | null {
    const effectiveUserId = userId ?? DEFAULT_USER_ID;
    try {
      const resolved = this.resolveTarget
        ? this.resolveTarget(sched)
        : sched.targetType === "agent"
          ? {
              agentId: sched.targetId,
              executorKind: "builtin",
              strategy: "react" as const,
              approvalMode: null,
              approvalModeSource: null,
            }
          : (() => {
              throw new NangoError(
                "INVALID_STATE",
                `Unsupported schedule target type '${sched.targetType}'`,
              );
            })();
      // CONTRACT: Persist session, task, and schedule watermark atomically before scheduling
      // so a mid-dispatch crash can never fire the same time slot twice on boot.
      const task = this.kernel.db.tx(() => {
        const session = this.kernel.store.createSession({
          userId: effectiveUserId,
          kind: "internal",
          activeAgentId: resolved.agentId,
        });
        const created = this.kernel.store.createTask({
          sessionId: session.id,
          scheduleId: sched.id,
          title: `[Schedule] ${sched.name}`,
          goal: sched.goal || `Run scheduled ${sched.targetType}: ${sched.targetId}`,
          agentId: resolved.agentId,
          executorKind: resolved.executorKind,
          strategy: resolved.strategy,
          approvalMode: resolved.approvalMode,
          approvalModeSource: resolved.approvalModeSource,
          input: {
            scheduleId: sched.id,
            targetType: sched.targetType,
            targetId: sched.targetId,
            ...(sched.inputs ? { inputs: sched.inputs } : {}),
          },
          deliveryMode: "notify",
          unattended: true,
          status: "queued",
        });
        this.kernel.store.upsertScheduleState({
          scheduleId: sched.id,
          ...(scheduledFireIso ? { lastFiredAt: scheduledFireIso } : {}),
          lastTaskId: created.id,
          lastError: null,
        });
        return created;
      });
      this.kernel.scheduleTask(task.id);
      return task;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.kernel.store.upsertScheduleState({
        scheduleId: sched.id,
        ...(scheduledFireIso ? { lastFiredAt: scheduledFireIso } : {}),
        lastError: msg,
      });
      return null;
    }
  }
}
