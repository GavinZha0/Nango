import type { ScheduleStateRecord } from "@nango/shared";
import type { KernelDb } from "../db/client.js";
import { mapScheduleState } from "../db/schema.js";

export class ScheduleStateStore {
  private readonly db: KernelDb;

  constructor(db: KernelDb) {
    this.db = db;
  }

  getScheduleState(scheduleId: string): ScheduleStateRecord | null {
    const row = this.db.sqlite
      .prepare(`SELECT * FROM schedule_state WHERE schedule_id = ?`)
      .get(scheduleId) as Record<string, unknown> | undefined;
    return row ? mapScheduleState(row) : null;
  }

  listScheduleStates(): ScheduleStateRecord[] {
    const rows = this.db.sqlite.prepare(`SELECT * FROM schedule_state`).all() as Array<
      Record<string, unknown>
    >;
    return rows.map(mapScheduleState);
  }

  upsertScheduleState(input: {
    scheduleId: string;
    lastFiredAt?: string | null;
    lastTaskId?: string | null;
    lastError?: string | null;
  }): ScheduleStateRecord {
    const existing = this.getScheduleState(input.scheduleId);
    const now = new Date().toISOString();
    const lastFiredAt =
      input.lastFiredAt !== undefined ? input.lastFiredAt : (existing?.lastFiredAt ?? null);
    const lastTaskId =
      input.lastTaskId !== undefined ? input.lastTaskId : (existing?.lastTaskId ?? null);
    const lastError =
      input.lastError !== undefined ? input.lastError : (existing?.lastError ?? null);
    this.db.sqlite
      .prepare(
        `INSERT INTO schedule_state (schedule_id, last_fired_at, last_task_id, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(schedule_id) DO UPDATE SET
           last_fired_at = excluded.last_fired_at,
           last_task_id = excluded.last_task_id,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .run(input.scheduleId, lastFiredAt, lastTaskId, lastError, now);
    return this.getScheduleState(input.scheduleId)!;
  }

  deleteScheduleState(scheduleId: string): void {
    this.db.sqlite.prepare(`DELETE FROM schedule_state WHERE schedule_id = ?`).run(scheduleId);
  }
}
