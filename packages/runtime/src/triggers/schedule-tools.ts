// Built-in schedule management tools for Supervisor and schedule-enabled agents.
import {
  NangoError,
  alphabeticCompare,
  type CapabilityGrant,
  type ScheduleConfig,
  type ScheduleIntervalUnit,
  type ScheduleStateRecord,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";
import { deleteScheduleConfig, saveScheduleConfig } from "../workspace/writer.js";
import { nextFireAt, validateTriggerSpec } from "./schedule-trigger.js";

export interface ScheduleToolProviderOptions {
  rootDir: string;
  getSchedules: () => ReadonlyMap<string, ScheduleConfig>;
  getScheduleState: (id: string) => ScheduleStateRecord | null;
  hasExecutor?: (kind: string) => boolean;
  resetScheduleState?: (id: string) => void;
  deleteScheduleState?: (id: string) => void;
  onChanged?: () => void;
}

function slugifyScheduleId(name: string, existing: ReadonlyMap<string, ScheduleConfig>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || `sched-${Date.now().toString(36)}`;
  const validBase = /^[a-z0-9]/.test(base) ? base : `sched-${base}`;
  if (!existing.has(validBase)) return validBase;
  for (let i = 2; i < 1000; i++) {
    const c = `${validBase}-${i}`;
    if (!existing.has(c)) return c;
  }
  return `sched-${Date.now().toString(36)}`;
}

export class ScheduleToolProvider implements ToolProvider {
  readonly namespace = "schedules";
  private readonly opts: ScheduleToolProviderOptions;

  constructor(opts: ScheduleToolProviderOptions) {
    this.opts = opts;
  }

  async listTools(caps: CapabilityGrant): Promise<ToolDefinition[]> {
    const allowed = caps.allowedTools;
    const isSupervisor = caps.agentId === "supervisor";
    const explicitlyAllowed =
      allowed?.some((t) => t === "schedule" || t === "list_schedules" || t === "create_schedule") ??
      false;
    if (!isSupervisor && !explicitlyAllowed) return [];

    return [
      {
        name: "list_schedules",
        description:
          "List all configured scheduled tasks with their next run time and last status.",
        inputSchema: { type: "object", properties: {} },
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "create_schedule",
        description:
          "Create a new one-shot or recurring schedule targeting an agent or workflow. Use ISO 8601 UTC startAt and an IANA timezone.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Human-readable schedule name" },
            targetType: { type: "string", enum: ["agent", "workflow", "test_suite"] },
            targetId: {
              type: "string",
              description: "Agent id (built-in or ext:...) or workflow id",
            },
            goal: { type: "string", description: "Natural language task prompt for the agent" },
            startAt: { type: "string", description: "ISO 8601 first-fire timestamp" },
            endAt: { type: "string", description: "Optional ISO 8601 end timestamp" },
            intervalValue: { type: "number", description: "Positive integer repeat interval" },
            intervalUnit: { type: "string", enum: ["minute", "hour", "day", "week", "month"] },
            timezone: { type: "string", description: "IANA timezone (e.g. Asia/Shanghai, UTC)" },
            enabled: { type: "boolean" },
          },
          required: ["name", "targetId", "goal", "startAt"],
        },
        isWrite: true,
        riskLevel: "high",
      },
      {
        name: "update_schedule",
        description:
          "Update an existing schedule by id (enable/disable, change time, goal, or target).",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", description: "Schedule id" },
            name: { type: "string" },
            targetId: { type: "string" },
            goal: { type: "string" },
            startAt: { type: "string" },
            endAt: { type: ["string", "null"] },
            intervalValue: { type: ["number", "null"] },
            intervalUnit: {
              type: ["string", "null"],
              enum: ["minute", "hour", "day", "week", "month", null],
            },
            timezone: { type: "string" },
            enabled: { type: "boolean" },
          },
          required: ["id"],
        },
        isWrite: true,
        riskLevel: "high",
      },
      {
        name: "delete_schedule",
        description: "Delete a schedule by id.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string", description: "Schedule id" } },
          required: ["id"],
        },
        isWrite: true,
        riskLevel: "high",
      },
    ];
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    const all = this.opts.getSchedules();

    if (toolName === "list_schedules") {
      const items = [...all.values()]
        .sort((a, b) => alphabeticCompare(a.name, b.name))
        .map((s) => {
          const st = this.opts.getScheduleState(s.id);
          return {
            ...s,
            lastFiredAt: st?.lastFiredAt ?? null,
            lastTaskId: st?.lastTaskId ?? null,
            lastError: st?.lastError ?? null,
            nextRunAt: nextFireAt(s, st?.lastFiredAt)?.toISOString() ?? null,
          };
        });
      return { ok: true, schedules: items };
    }

    if (toolName === "create_schedule") {
      const name = String(input.name ?? "").trim();
      const targetId = String(input.targetId ?? "").trim();
      const goal = String(input.goal ?? "").trim();
      const startAt = String(input.startAt ?? "").trim();
      if (!name || !targetId || !goal || !startAt) {
        throw new NangoError("INVALID_STATE", "name, targetId, goal, and startAt are required");
      }
      const intervalValue = typeof input.intervalValue === "number" ? input.intervalValue : null;
      const intervalUnit =
        typeof input.intervalUnit === "string"
          ? (input.intervalUnit as ScheduleIntervalUnit)
          : null;
      const timezone =
        typeof input.timezone === "string" && input.timezone.trim() ? input.timezone.trim() : "UTC";
      const endAt =
        typeof input.endAt === "string" && input.endAt.trim() ? input.endAt.trim() : null;
      const check = validateTriggerSpec({ startAt, endAt, intervalValue, intervalUnit, timezone });
      if (!check.ok) throw new NangoError("INVALID_STATE", check.error);

      const targetType =
        input.targetType === "workflow" || input.targetType === "test_suite"
          ? input.targetType
          : "agent";
      if (
        (targetType === "workflow" || targetType === "test_suite") &&
        this.opts.hasExecutor &&
        !this.opts.hasExecutor(targetType)
      ) {
        throw new NangoError(
          "INVALID_STATE",
          `Unsupported schedule targetType '${targetType}': no executor registered`,
        );
      }

      const id = slugifyScheduleId(name, all);
      const saved = saveScheduleConfig(this.opts.rootDir, id, {
        name,
        targetType,
        targetId,
        goal,
        startAt,
        endAt,
        intervalValue,
        intervalUnit,
        timezone,
        enabled: typeof input.enabled === "boolean" ? input.enabled : true,
        ownerUserId: ctx.userId,
      });
      this.opts.onChanged?.();
      return { ok: true, schedule: saved, nextRunAt: nextFireAt(saved)?.toISOString() ?? null };
    }

    if (toolName === "update_schedule") {
      const id = String(input.id ?? "").trim();
      const existing = all.get(id);
      if (!existing) throw new NangoError("NOT_FOUND", `Schedule not found: '${id}'`);
      const merged: Omit<ScheduleConfig, "id"> = {
        name:
          typeof input.name === "string" && input.name.trim() ? input.name.trim() : existing.name,
        enabled: typeof input.enabled === "boolean" ? input.enabled : existing.enabled,
        targetType: existing.targetType,
        targetId:
          typeof input.targetId === "string" && input.targetId.trim()
            ? input.targetId.trim()
            : existing.targetId,
        goal: typeof input.goal === "string" ? input.goal.trim() : existing.goal,
        inputs: existing.inputs,
        startAt:
          typeof input.startAt === "string" && input.startAt.trim()
            ? input.startAt.trim()
            : existing.startAt,
        endAt:
          input.endAt === null
            ? null
            : typeof input.endAt === "string"
              ? input.endAt
              : existing.endAt,
        intervalValue:
          input.intervalValue === null
            ? null
            : typeof input.intervalValue === "number"
              ? input.intervalValue
              : existing.intervalValue,
        intervalUnit:
          input.intervalUnit === null
            ? null
            : typeof input.intervalUnit === "string"
              ? (input.intervalUnit as ScheduleIntervalUnit)
              : existing.intervalUnit,
        timezone:
          typeof input.timezone === "string" && input.timezone.trim()
            ? input.timezone.trim()
            : existing.timezone,
        ownerUserId: existing.ownerUserId,
      };
      const check = validateTriggerSpec({ ...merged, allowPastOneShot: true });
      if (!check.ok) throw new NangoError("INVALID_STATE", check.error);
      const saved = saveScheduleConfig(this.opts.rootDir, id, merged);
      const timingChanged =
        existing.startAt !== saved.startAt ||
        (existing.endAt ?? null) !== (saved.endAt ?? null) ||
        (existing.intervalValue ?? null) !== (saved.intervalValue ?? null) ||
        (existing.intervalUnit ?? null) !== (saved.intervalUnit ?? null) ||
        existing.timezone !== saved.timezone;
      if (saved.enabled && (timingChanged || !existing.enabled)) {
        this.opts.resetScheduleState?.(id);
      }
      this.opts.onChanged?.();
      const st = this.opts.getScheduleState(id);
      return {
        ok: true,
        schedule: saved,
        nextRunAt: nextFireAt(saved, st?.lastFiredAt)?.toISOString() ?? null,
      };
    }

    if (toolName === "delete_schedule") {
      const id = String(input.id ?? "").trim();
      if (!all.has(id)) throw new NangoError("NOT_FOUND", `Schedule not found: '${id}'`);
      deleteScheduleConfig(this.opts.rootDir, id);
      this.opts.deleteScheduleState?.(id);
      this.opts.onChanged?.();
      return { ok: true, id };
    }

    throw new NangoError("NOT_FOUND", `Unknown schedule tool: ${toolName}`);
  }
}
