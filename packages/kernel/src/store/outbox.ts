import type { OutboxRecord } from "@nango/shared";
import type { KernelDb } from "../db/client.js";
import { mapOutbox } from "../db/schema.js";

export class OutboxStore {
  private readonly db: KernelDb;

  constructor(db: KernelDb) {
    this.db = db;
  }

  listPendingOutbox(now = new Date().toISOString()): OutboxRecord[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM outbox
         WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)
         ORDER BY created_at ASC`,
      )
      .all(now) as Array<Record<string, unknown>>;
    return rows.map(mapOutbox);
  }

  listOutbox(taskId?: string): OutboxRecord[] {
    const rows = (
      taskId
        ? this.db.sqlite
            .prepare(`SELECT * FROM outbox WHERE task_id = ? ORDER BY created_at ASC`)
            .all(taskId)
        : this.db.sqlite.prepare(`SELECT * FROM outbox ORDER BY created_at ASC`).all()
    ) as Array<Record<string, unknown>>;
    return rows.map(mapOutbox);
  }

  markOutboxSent(id: string): void {
    this.db.sqlite
      .prepare(
        `UPDATE outbox SET status = 'sent', attempts = attempts + 1, next_retry_at = NULL WHERE id = ?`,
      )
      .run(id);
  }

  markOutboxRetry(id: string, error: string, nextRetryAt: string | null): void {
    const status = nextRetryAt ? "pending" : "failed";
    this.db.sqlite
      .prepare(
        `UPDATE outbox SET status = ?, attempts = attempts + 1, last_error = ?, next_retry_at = ? WHERE id = ?`,
      )
      .run(status, error, nextRetryAt, id);
  }

  listNotificationsForUser(
    userId: string,
    opts?: { unreadOnly?: boolean; limit?: number },
  ): OutboxRecord[] {
    const limit = Math.max(1, Math.min(opts?.limit ?? 50, 200));
    const unreadClause = opts?.unreadOnly ? "AND o.read_at IS NULL" : "";
    const rows = this.db.sqlite
      .prepare(
        `SELECT o.* FROM outbox o
         JOIN task t ON t.id = o.task_id
         JOIN session s ON s.id = t.session_id
         WHERE s.user_id = ? ${unreadClause}
         ORDER BY o.created_at DESC
         LIMIT ?`,
      )
      .all(userId, limit) as Array<Record<string, unknown>>;
    return rows.map(mapOutbox);
  }

  markOutboxRead(id: string, userId: string): OutboxRecord | null {
    const row = this.db.sqlite
      .prepare(
        `SELECT o.* FROM outbox o
         JOIN task t ON t.id = o.task_id
         JOIN session s ON s.id = t.session_id
         WHERE o.id = ? AND s.user_id = ?`,
      )
      .get(id, userId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const ts = new Date().toISOString();
    this.db.sqlite
      .prepare(`UPDATE outbox SET read_at = COALESCE(read_at, ?) WHERE id = ?`)
      .run(ts, id);
    const updated = this.db.sqlite.prepare(`SELECT * FROM outbox WHERE id = ?`).get(id) as Record<
      string,
      unknown
    >;
    return mapOutbox(updated);
  }

  markAllOutboxRead(userId: string): number {
    const ts = new Date().toISOString();
    const res = this.db.sqlite
      .prepare(
        `UPDATE outbox SET read_at = ?
         WHERE read_at IS NULL
           AND task_id IN (
             SELECT t.id FROM task t
             JOIN session s ON s.id = t.session_id
             WHERE s.user_id = ?
           )`,
      )
      .run(ts, userId);
    return Number(res.changes);
  }
}
