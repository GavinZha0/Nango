// Atomic SQLite persistence for all 7 kernel tables.
import type {
  ApprovalMode,
  ApprovalModeSource,
  BlobRef,
  CanonicalEvent,
  DeliveryMode,
  InboxRecord,
  InboxSource,
  InboxStatus,
  InteractionKind,
  InteractionRecord,
  InteractionStatus,
  OutboxRecord,
  PlanStep,
  RunEventRecord,
  RunRecord,
  RunStatus,
  ScheduleStateRecord,
  SessionKind,
  SessionRecord,
  SessionState,
  TaskRecord,
  TaskStatus,
  TaskStrategy,
  TokenUsage,
  WaitForCondition,
} from "@nango/shared";
import { DEFAULT_USER_ID, NangoError, createId } from "@nango/shared";
import type { BlobStore } from "./db/blobs.js";
import type { KernelDb } from "./db/client.js";
import {
  mapInbox,
  mapInteraction,
  mapOutbox,
  mapRun,
  mapRunEvent,
  mapScheduleState,
  mapSession,
  mapTask,
} from "./db/schema.js";

const nowIso = () => new Date().toISOString();

export interface StepCheckpointInput {
  runId: string;
  taskId: string;
  stepNo: number;
  events: Array<{
    eventType: CanonicalEvent["type"] | "step.messages";
    payload: unknown;
    raw?: unknown;
  }>;
  usage?: TokenUsage;
  taskStatus?: TaskStatus;
  runStatus?: RunStatus;
  outcomeSummary?: string | null;
  error?: string | null;
  plan?: PlanStep[] | null;
  waitFor?: WaitForCondition | null;
  interaction?: {
    id?: string;
    toolCallId?: string | null;
    kind: InteractionKind;
    title: string;
    payload: unknown;
    expiresAt?: string | null;
  };
  interactions?: Array<{
    id?: string;
    toolCallId?: string | null;
    kind: InteractionKind;
    title: string;
    payload: unknown;
    expiresAt?: string | null;
  }>;
  outbox?: Array<{
    channel: string;
    payload: unknown;
  }>;
  inbox?: Array<{
    sessionId: string;
    source: InboxSource;
    eventType: string;
    dedupeKey: string;
    payload: unknown;
  }>;
}

export class KernelStore {
  readonly db: KernelDb;
  readonly blobs: BlobStore;

  constructor(db: KernelDb, blobs: BlobStore) {
    this.db = db;
    this.blobs = blobs;
  }

  // --- Session ---
  createSession(input: {
    id?: string;
    userId?: string;
    kind?: SessionKind;
    activeAgentId: string;
    workingDir?: string | null;
  }): SessionRecord {
    const id = input.id ?? createId("ses");
    const now = nowIso();
    this.db.sqlite
      .prepare(
        `INSERT INTO session (id, user_id, kind, active_agent_id, state, working_dir, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'idle', ?, ?, ?)`,
      )
      .run(
        id,
        input.userId ?? DEFAULT_USER_ID,
        input.kind ?? "chat",
        input.activeAgentId,
        input.workingDir ?? null,
        now,
        now,
      );
    return this.getSessionOrThrow(id);
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db.sqlite.prepare(`SELECT * FROM session WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapSession(row) : null;
  }

  getSessionOrThrow(id: string): SessionRecord {
    const s = this.getSession(id);
    if (!s) throw new NangoError("NOT_FOUND", `Session not found: ${id}`);
    return s;
  }

  assertSessionOwner(sessionId: string, userId: string): SessionRecord {
    const s = this.getSessionOrThrow(sessionId);
    if (s.userId !== userId) {
      throw new NangoError("POLICY_DENIED", `Session '${sessionId}' belongs to another user`);
    }
    return s;
  }

  getTaskUserId(taskId: string): string | null {
    const row = this.db.sqlite
      .prepare(`SELECT s.user_id FROM task t JOIN session s ON s.id = t.session_id WHERE t.id = ?`)
      .get(taskId) as { user_id?: string } | undefined;
    return row?.user_id ?? null;
  }

  assertTaskOwner(taskId: string, userId: string): TaskRecord {
    const t = this.getTaskOrThrow(taskId);
    this.assertSessionOwner(t.sessionId, userId);
    return t;
  }

  getInteractionUserId(interactionId: string): string | null {
    const row = this.db.sqlite
      .prepare(
        `SELECT s.user_id FROM interaction i
         JOIN task t ON t.id = i.task_id
         JOIN session s ON s.id = t.session_id
         WHERE i.id = ?`,
      )
      .get(interactionId) as { user_id?: string } | undefined;
    return row?.user_id ?? null;
  }

  assertInteractionOwner(interactionId: string, userId: string): InteractionRecord {
    const item = this.getInteractionOrThrow(interactionId);
    this.assertTaskOwner(item.taskId, userId);
    return item;
  }

  listSessions(
    limit = 50,
    filter?: { kind?: SessionKind; userId?: string; agentId?: string },
  ): SessionRecord[] {
    const conds: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.kind) {
      conds.push("kind = ?");
      args.push(filter.kind);
    }
    if (filter?.userId) {
      conds.push("user_id = ?");
      args.push(filter.userId);
    }
    if (filter?.agentId) {
      conds.push("active_agent_id = ?");
      args.push(filter.agentId);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    args.push(limit);
    const rows = this.db.sqlite
      .prepare(`SELECT * FROM session ${where} ORDER BY pinned DESC, updated_at DESC LIMIT ?`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map(mapSession);
  }

  updateSession(
    id: string,
    patch: {
      activeAgentId?: string;
      title?: string | null;
      pinned?: boolean;
      state?: SessionState;
      handoffSummary?: string | null;
      compactionSummary?: string | null;
      compactedBeforeEventId?: string | null;
      workingDir?: string | null;
    },
  ): void {
    const sets: string[] = ["updated_at = ?"];
    const args: Array<string | number | null> = [nowIso()];
    if (patch.activeAgentId !== undefined) {
      sets.push("active_agent_id = ?");
      args.push(patch.activeAgentId);
    }
    if (patch.title !== undefined) {
      sets.push("title = ?");
      args.push(patch.title);
    }
    if (patch.pinned !== undefined) {
      sets.push("pinned = ?");
      args.push(patch.pinned ? 1 : 0);
    }
    if (patch.state !== undefined) {
      sets.push("state = ?");
      args.push(patch.state);
    }
    if (patch.handoffSummary !== undefined) {
      sets.push("handoff_summary = ?");
      args.push(patch.handoffSummary);
    }
    if (patch.compactionSummary !== undefined) {
      sets.push("compaction_summary = ?");
      args.push(patch.compactionSummary);
    }
    if (patch.compactedBeforeEventId !== undefined) {
      sets.push("compacted_before_event_id = ?");
      args.push(patch.compactedBeforeEventId);
    }
    if (patch.workingDir !== undefined) {
      sets.push("working_dir = ?");
      args.push(patch.workingDir);
    }
    args.push(id);
    this.db.sqlite.prepare(`UPDATE session SET ${sets.join(", ")} WHERE id = ?`).run(...args);
  }

  refreshSessionState(sessionId: string): SessionRecord["state"] {
    const tasks = this.listTasks({ sessionId });
    const hasRunning = tasks.some((t) => t.status === "running");
    const hasSleeping = tasks.some((t) => t.status === "sleeping");
    const nextState: SessionRecord["state"] = hasRunning
      ? "busy"
      : hasSleeping
        ? "sleeping"
        : "idle";
    this.updateSession(sessionId, { state: nextState });
    return nextState;
  }

  refreshBusySessions(): void {
    this.db.sqlite
      .prepare(
        `UPDATE session
         SET state = CASE
           WHEN EXISTS (SELECT 1 FROM task WHERE task.session_id = session.id AND task.status = 'sleeping')
           THEN 'sleeping'
           ELSE 'idle'
         END,
         updated_at = ?
         WHERE state = 'busy'`,
      )
      .run(nowIso());
  }

  deleteSession(id: string): void {
    const res = this.db.sqlite.prepare(`DELETE FROM session WHERE id = ?`).run(id);
    if (res.changes === 0) throw new NangoError("NOT_FOUND", `Session not found: ${id}`);
    this.db.sqlite.prepare(`DELETE FROM session_message_fts WHERE session_id = ?`).run(id);
  }

  // --- Task ---
  createTask(input: {
    id?: string;
    sessionId: string;
    parentTaskId?: string | null;
    scheduleId?: string | null;
    agentId?: string | null;
    executorKind?: string | null;
    title: string;
    goal: string;
    input?: unknown;
    strategy?: TaskStrategy;
    joinGroupId?: string | null;
    deliveryMode?: DeliveryMode;
    workingDir?: string | null;
    unattended?: boolean;
    approvalMode?: ApprovalMode | null;
    approvalModeSource?: ApprovalModeSource | null;
    clientRequestId?: string | null;
    status?: TaskStatus;
  }): TaskRecord {
    const id = input.id ?? createId("tsk");
    const now = nowIso();
    this.db.sqlite
      .prepare(
        `INSERT INTO task (id, session_id, parent_task_id, schedule_id, agent_id, executor_kind, title, goal, input_json, strategy, join_group_id, delivery_mode, working_dir, unattended, approval_mode, approval_mode_source, client_request_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.parentTaskId ?? null,
        input.scheduleId ?? null,
        input.agentId ?? null,
        input.executorKind ?? null,
        input.title,
        input.goal,
        input.input === undefined ? null : JSON.stringify(input.input),
        input.strategy ?? "react",
        input.joinGroupId ?? null,
        input.deliveryMode ?? "notify",
        input.workingDir ?? null,
        input.unattended ? 1 : 0,
        input.approvalMode ?? null,
        input.approvalModeSource ?? null,
        input.clientRequestId ?? null,
        input.status ?? "queued",
        now,
        now,
      );
    return this.getTaskOrThrow(id);
  }

  getTaskByClientRequestId(sessionId: string, clientRequestId: string): TaskRecord | null {
    const row = this.db.sqlite
      .prepare(`SELECT * FROM task WHERE session_id = ? AND client_request_id = ?`)
      .get(sessionId, clientRequestId) as Record<string, unknown> | undefined;
    return row ? mapTask(row) : null;
  }

  getTask(id: string): TaskRecord | null {
    const row = this.db.sqlite.prepare(`SELECT * FROM task WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapTask(row) : null;
  }

  getTaskOrThrow(id: string): TaskRecord {
    const t = this.getTask(id);
    if (!t) throw new NangoError("NOT_FOUND", `Task not found: ${id}`);
    return t;
  }

  listTasks(filter?: {
    sessionId?: string;
    userId?: string;
    status?: TaskStatus;
    joinGroupId?: string;
    parentTaskId?: string;
    scheduleId?: string;
  }): TaskRecord[] {
    const conds: string[] = [];
    const args: string[] = [];
    const joinSession = Boolean(filter?.userId);
    const p = joinSession ? "t." : "";
    if (filter?.sessionId) {
      conds.push(`${p}session_id = ?`);
      args.push(filter.sessionId);
    }
    if (filter?.userId) {
      conds.push("s.user_id = ?");
      args.push(filter.userId);
    }
    if (filter?.status) {
      conds.push(`${p}status = ?`);
      args.push(filter.status);
    }
    if (filter?.joinGroupId) {
      conds.push(`${p}join_group_id = ?`);
      args.push(filter.joinGroupId);
    }
    if (filter?.parentTaskId) {
      conds.push(`${p}parent_task_id = ?`);
      args.push(filter.parentTaskId);
    }
    if (filter?.scheduleId) {
      conds.push(`${p}schedule_id = ?`);
      args.push(filter.scheduleId);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const from = joinSession ? `FROM task t JOIN session s ON s.id = t.session_id` : `FROM task`;
    const selectCols = joinSession ? "t.*" : "*";
    const rows = this.db.sqlite
      .prepare(`SELECT ${selectCols} ${from} ${where} ORDER BY ${p}created_at ASC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map(mapTask);
  }

  updateTask(
    id: string,
    patch: {
      status?: TaskStatus;
      plan?: PlanStep[] | null;
      waitFor?: WaitForCondition | null;
      wakeReceiptId?: string | null;
      outcomeSummary?: string | null;
      error?: string | null;
      completedAt?: string | null;
    },
  ): void {
    const sets: string[] = ["updated_at = ?"];
    const args: Array<string | null> = [nowIso()];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      args.push(patch.status);
    }
    if (patch.plan !== undefined) {
      sets.push("plan_json = ?");
      args.push(patch.plan ? JSON.stringify(patch.plan) : null);
    }
    if (patch.waitFor !== undefined) {
      sets.push("wait_for_json = ?");
      args.push(patch.waitFor ? JSON.stringify(patch.waitFor) : null);
    }
    if (patch.wakeReceiptId !== undefined) {
      sets.push("wake_receipt_id = ?");
      args.push(patch.wakeReceiptId);
    }
    if (patch.outcomeSummary !== undefined) {
      sets.push("outcome_summary = ?");
      args.push(patch.outcomeSummary);
    }
    if (patch.error !== undefined) {
      sets.push("error = ?");
      args.push(patch.error);
    }
    if (patch.completedAt !== undefined) {
      sets.push("completed_at = ?");
      args.push(patch.completedAt);
    }
    args.push(id);
    this.db.sqlite.prepare(`UPDATE task SET ${sets.join(", ")} WHERE id = ?`).run(...args);
  }

  // --- Schedule State ---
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
    const now = nowIso();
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

  // --- Run & Events ---
  createRun(input: { taskId: string; executorKind: string; agentId: string }): RunRecord {
    const row = this.db.sqlite
      .prepare(`SELECT COALESCE(MAX(attempt_no), 0) AS max_no FROM run WHERE task_id = ?`)
      .get(input.taskId) as { max_no: number };
    const id = createId("run");
    const now = nowIso();
    this.db.sqlite
      .prepare(
        `INSERT INTO run (id, task_id, executor_kind, agent_id, attempt_no, step_cursor, status, started_at)
         VALUES (?, ?, ?, ?, ?, 0, 'running', ?)`,
      )
      .run(id, input.taskId, input.executorKind, input.agentId, Number(row.max_no) + 1, now);
    return this.getRunOrThrow(id);
  }

  getRun(id: string): RunRecord | null {
    const row = this.db.sqlite.prepare(`SELECT * FROM run WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapRun(row) : null;
  }

  getRunOrThrow(id: string): RunRecord {
    const r = this.getRun(id);
    if (!r) throw new NangoError("NOT_FOUND", `Run not found: ${id}`);
    return r;
  }

  setRunExternalRef(runId: string, ref: RunRecord["externalRef"]): void {
    this.db.sqlite
      .prepare(`UPDATE run SET external_ref_json = ? WHERE id = ?`)
      .run(ref ? JSON.stringify(ref) : null, runId);
  }

  getLastRunExternalRef(taskId: string): RunRecord["externalRef"] {
    const row = this.db.sqlite
      .prepare(
        `SELECT external_ref_json FROM run WHERE task_id = ? AND external_ref_json IS NOT NULL ORDER BY attempt_no DESC LIMIT 1`,
      )
      .get(taskId) as { external_ref_json?: string } | undefined;
    return row?.external_ref_json
      ? (JSON.parse(row.external_ref_json) as NonNullable<RunRecord["externalRef"]>)
      : null;
  }

  getLastSessionExternalRef(sessionId: string, agentId: string): RunRecord["externalRef"] {
    const row = this.db.sqlite
      .prepare(
        `SELECT r.external_ref_json FROM run r
         JOIN task t ON t.id = r.task_id
         WHERE t.session_id = ? AND r.agent_id = ? AND r.external_ref_json IS NOT NULL
         ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`,
      )
      .get(sessionId, agentId) as { external_ref_json?: string } | undefined;
    return row?.external_ref_json
      ? (JSON.parse(row.external_ref_json) as NonNullable<RunRecord["externalRef"]>)
      : null;
  }

  listRuns(filter?: { taskId?: string; status?: RunStatus }): RunRecord[] {
    const conds: string[] = [];
    const args: string[] = [];
    if (filter?.taskId) {
      conds.push("task_id = ?");
      args.push(filter.taskId);
    }
    if (filter?.status) {
      conds.push("status = ?");
      args.push(filter.status);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = this.db.sqlite
      .prepare(`SELECT * FROM run ${where} ORDER BY started_at ASC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map(mapRun);
  }

  nextEventSeq(runId: string): number {
    const row = this.db.sqlite
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM run_event WHERE run_id = ?`)
      .get(runId) as { max_seq: number };
    return Number(row.max_seq) + 1;
  }

  appendRunEvent(
    runId: string,
    stepNo: number,
    eventType: string,
    payload: unknown,
    raw?: unknown,
  ): RunEventRecord {
    let finalPayload = payload;
    if (eventType === "tool.result" && payload && typeof payload === "object") {
      const p = payload as Record<string, unknown>;
      const ext = this.blobs.maybeExternalize(p.result);
      if (ext.blobRef) {
        finalPayload = { ...p, result: ext.blobRef.preview, blobRef: ext.blobRef };
      }
    }
    const id = createId("evt");
    const seq = this.nextEventSeq(runId);
    const now = nowIso();
    this.db.sqlite
      .prepare(
        `INSERT INTO run_event (id, run_id, step_no, seq, event_type, payload_json, raw_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        runId,
        stepNo,
        seq,
        eventType,
        JSON.stringify(finalPayload),
        raw === undefined ? null : JSON.stringify(raw),
        now,
      );
    if (eventType === "text.message" && finalPayload && typeof finalPayload === "object") {
      const p = finalPayload as { role?: unknown; text?: unknown };
      if (
        (p.role === "user" || p.role === "assistant") &&
        typeof p.text === "string" &&
        p.text.trim().length > 0
      ) {
        const owner = this.db.sqlite
          .prepare(
            `SELECT t.session_id, s.user_id FROM run r
             JOIN task t ON t.id = r.task_id
             JOIN session s ON s.id = t.session_id
             WHERE r.id = ?`,
          )
          .get(runId) as { session_id: string; user_id: string } | undefined;
        if (owner) {
          this.db.sqlite
            .prepare(
              `INSERT INTO session_message_fts (event_id, session_id, user_id, role, created_at, text)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(id, owner.session_id, owner.user_id, p.role, now, p.text);
        }
      }
    }
    return {
      id,
      runId,
      stepNo,
      seq,
      eventType,
      payload: finalPayload,
      raw: raw ?? null,
      createdAt: now,
    };
  }

  listRunEvents(runId: string): RunEventRecord[] {
    const rows = this.db.sqlite
      .prepare(`SELECT * FROM run_event WHERE run_id = ? ORDER BY seq ASC`)
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map(mapRunEvent);
  }

  // SECURITY: Verify that a BlobStore path was produced by a tool.result owned by this userId.
  hasUserBlobRef(userId: string, blobPath: string): boolean {
    const row = this.db.sqlite
      .prepare(
        `SELECT 1 AS found FROM run_event re
         JOIN run r ON r.id = re.run_id
         JOIN task t ON t.id = r.task_id
         JOIN session s ON s.id = t.session_id
         WHERE s.user_id = ?
           AND re.event_type = 'tool.result'
           AND (
             json_extract(re.payload_json, '$.result.blobRef') = ?
             OR json_extract(re.payload_json, '$.result.__blobRef.path') = ?
             OR json_extract(re.payload_json, '$.blobRef.path') = ?
           )
         LIMIT 1`,
      )
      .get(userId, blobPath, blobPath, blobPath);
    return Boolean(row);
  }

  listTaskEvents(taskId: string): RunEventRecord[] {
    const rows = this.db.sqlite
      .prepare(
        `SELECT re.* FROM run_event re
         JOIN run r ON r.id = re.run_id
         WHERE r.task_id = ?
         ORDER BY r.attempt_no ASC, re.seq ASC`,
      )
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map(mapRunEvent);
  }

  listSessionEvents(sessionId: string): Array<RunEventRecord & { taskId: string }> {
    const rows = this.db.sqlite
      .prepare(
        `SELECT re.*, r.task_id FROM run_event re
         JOIN run r ON r.id = re.run_id
         JOIN task t ON t.id = r.task_id
         WHERE t.session_id = ?
         ORDER BY t.created_at ASC, r.attempt_no ASC, re.seq ASC`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ ...mapRunEvent(r), taskId: r.task_id as string }));
  }

  // Main-thread chat history: only top-level tasks, ordered consistently by global insertion rowid.
  listMainSessionEvents(sessionId: string, afterEventId?: string | null): RunEventRecord[] {
    const rows = afterEventId
      ? (this.db.sqlite
          .prepare(
            `SELECT re.* FROM run_event re
             JOIN run r ON r.id = re.run_id
             JOIN task t ON t.id = r.task_id
             WHERE t.session_id = ? AND t.parent_task_id IS NULL
               AND re.rowid > COALESCE((SELECT rowid FROM run_event WHERE id = ?), 0)
             ORDER BY re.rowid ASC`,
          )
          .all(sessionId, afterEventId) as Array<Record<string, unknown>>)
      : (this.db.sqlite
          .prepare(
            `SELECT re.* FROM run_event re
             JOIN run r ON r.id = re.run_id
             JOIN task t ON t.id = r.task_id
             WHERE t.session_id = ? AND t.parent_task_id IS NULL
             ORDER BY re.rowid ASC`,
          )
          .all(sessionId) as Array<Record<string, unknown>>);
    return rows.map(mapRunEvent);
  }

  listSessionEventsForReplay(
    sessionId: string,
    afterEventId?: string | null,
  ): Array<RunEventRecord & { taskId: string }> {
    const rows = afterEventId
      ? (this.db.sqlite
          .prepare(
            `SELECT re.*, r.task_id FROM run_event re
             JOIN run r ON r.id = re.run_id
             JOIN task t ON t.id = r.task_id
             WHERE t.session_id = ?
               AND re.event_type != 'step.messages'
               AND re.rowid > COALESCE((SELECT rowid FROM run_event WHERE id = ?), 0)
             ORDER BY re.rowid ASC`,
          )
          .all(sessionId, afterEventId) as Array<Record<string, unknown>>)
      : (this.db.sqlite
          .prepare(
            `SELECT re.*, r.task_id FROM run_event re
             JOIN run r ON r.id = re.run_id
             JOIN task t ON t.id = r.task_id
             WHERE t.session_id = ?
               AND re.event_type != 'step.messages'
             ORDER BY re.rowid ASC`,
          )
          .all(sessionId) as Array<Record<string, unknown>>);
    return rows.map((row) => ({ ...mapRunEvent(row), taskId: row.task_id as string }));
  }

  getLastSessionEventId(sessionId: string): string | null {
    const row = this.db.sqlite
      .prepare(
        `SELECT re.id FROM run_event re
         JOIN run r ON r.id = re.run_id
         JOIN task t ON t.id = r.task_id
         WHERE t.session_id = ? AND re.event_type != 'step.messages'
         ORDER BY re.rowid DESC LIMIT 1`,
      )
      .get(sessionId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  // CONTRACT: single ACID transaction committing events, cursor, interactions, outbox, and inbox together.
  commitStepCheckpoint(input: StepCheckpointInput): {
    events: RunEventRecord[];
    interaction?: InteractionRecord;
    interactions: InteractionRecord[];
  } {
    return this.db.tx(() => {
      const now = nowIso();
      const events = input.events.map((e) =>
        this.appendRunEvent(input.runId, input.stepNo, e.eventType, e.payload, e.raw),
      );

      const runSets = ["step_cursor = MAX(step_cursor, ?)"];
      const runArgs: Array<string | number | null> = [input.stepNo];
      if (input.usage) {
        const current = this.getRun(input.runId)?.usage;
        const merged: TokenUsage = {
          inputTokens: (current?.inputTokens ?? 0) + input.usage.inputTokens,
          outputTokens: (current?.outputTokens ?? 0) + input.usage.outputTokens,
          totalTokens: (current?.totalTokens ?? 0) + input.usage.totalTokens,
        };
        runSets.push("usage_json = ?");
        runArgs.push(JSON.stringify(merged));
      }
      if (input.runStatus) {
        runSets.push("status = ?");
        runArgs.push(input.runStatus);
        if (input.runStatus !== "running") {
          runSets.push("finished_at = ?");
          runArgs.push(now);
        }
      }
      if (input.error !== undefined) {
        runSets.push("error = ?");
        runArgs.push(input.error);
      }
      runArgs.push(input.runId);
      this.db.sqlite.prepare(`UPDATE run SET ${runSets.join(", ")} WHERE id = ?`).run(...runArgs);

      const toInsert = [
        ...(input.interaction ? [input.interaction] : []),
        ...(input.interactions ?? []),
      ];
      const interactions: InteractionRecord[] = [];
      for (const spec of toInsert) {
        const iid = spec.id ?? createId("int");
        this.db.sqlite
          .prepare(
            `INSERT INTO interaction (id, task_id, run_id, tool_call_id, kind, title, payload_json, status, expires_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
          )
          .run(
            iid,
            input.taskId,
            input.runId,
            spec.toolCallId ?? null,
            spec.kind,
            spec.title,
            JSON.stringify(spec.payload),
            spec.expiresAt ?? null,
            now,
          );
        interactions.push(this.getInteractionOrThrow(iid));
      }

      if (
        input.taskStatus !== undefined ||
        input.outcomeSummary !== undefined ||
        input.error !== undefined ||
        input.plan !== undefined ||
        input.waitFor !== undefined
      ) {
        this.updateTask(input.taskId, {
          ...(input.taskStatus !== undefined ? { status: input.taskStatus } : {}),
          ...(input.outcomeSummary !== undefined ? { outcomeSummary: input.outcomeSummary } : {}),
          ...(input.error !== undefined ? { error: input.error } : {}),
          ...(input.plan !== undefined ? { plan: input.plan } : {}),
          ...(input.waitFor !== undefined ? { waitFor: input.waitFor } : {}),
          ...(input.taskStatus === "completed" ||
          input.taskStatus === "failed" ||
          input.taskStatus === "cancelled"
            ? { completedAt: now }
            : {}),
        });
      }

      if (input.outbox) {
        for (const o of input.outbox) {
          this.enqueueOutbox(input.taskId, o.channel, o.payload);
        }
      }

      if (input.inbox) {
        for (const i of input.inbox) {
          this.enqueueInbox(i);
        }
      }

      return { events, interaction: interactions[0], interactions };
    });
  }

  // --- Interaction ---
  getInteraction(id: string): InteractionRecord | null {
    const row = this.db.sqlite.prepare(`SELECT * FROM interaction WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapInteraction(row) : null;
  }

  getInteractionOrThrow(id: string): InteractionRecord {
    const i = this.getInteraction(id);
    if (!i) throw new NangoError("NOT_FOUND", `Interaction not found: ${id}`);
    return i;
  }

  listInteractions(filter?: { taskId?: string; status?: InteractionStatus }): InteractionRecord[] {
    const conds: string[] = [];
    const args: string[] = [];
    if (filter?.taskId) {
      conds.push("task_id = ?");
      args.push(filter.taskId);
    }
    if (filter?.status) {
      conds.push("status = ?");
      args.push(filter.status);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = this.db.sqlite
      .prepare(`SELECT * FROM interaction ${where} ORDER BY created_at ASC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map(mapInteraction);
  }

  resolveInteraction(id: string, decision: unknown): InteractionRecord {
    const existing = this.getInteractionOrThrow(id);
    if (existing.status !== "pending") {
      throw new NangoError("INVALID_STATE", `Interaction ${id} is already ${existing.status}`);
    }
    const now = nowIso();
    this.db.sqlite
      .prepare(
        `UPDATE interaction SET status = 'resolved', decision_json = ?, resolved_at = ? WHERE id = ?`,
      )
      .run(JSON.stringify(decision), now, id);
    return this.getInteractionOrThrow(id);
  }

  cancelPendingInteractions(taskId: string): void {
    const now = nowIso();
    this.db.sqlite
      .prepare(
        `UPDATE interaction SET status = 'cancelled', resolved_at = ? WHERE task_id = ? AND status = 'pending'`,
      )
      .run(now, taskId);
  }

  // Returns all resolved interactions for a task that have not yet been applied in run_event.
  getUnappliedResolvedInteractions(taskId: string): InteractionRecord[] {
    const resolved = this.listInteractions({ taskId, status: "resolved" });
    if (resolved.length === 0) return [];
    const appliedIds = new Set<string>();
    for (const e of this.listTaskEvents(taskId)) {
      if (e.eventType === "interaction.resolved") {
        const iid = (e.payload as { interactionId?: string }).interactionId;
        if (iid) appliedIds.add(iid);
      }
    }
    return resolved.filter((item) => !appliedIds.has(item.id));
  }

  expirePendingInteractions(now = nowIso()): TaskRecord[] {
    return this.db.tx(() => {
      const rows = this.db.sqlite
        .prepare(
          `SELECT * FROM interaction WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
        )
        .all(now) as Array<Record<string, unknown>>;
      if (rows.length === 0) return [];

      const affectedTaskIds = new Set<string>();
      for (const r of rows) {
        const item = mapInteraction(r);
        this.db.sqlite
          .prepare(`UPDATE interaction SET status = 'expired', resolved_at = ? WHERE id = ?`)
          .run(now, item.id);
        affectedTaskIds.add(item.taskId);
      }

      const expiredTasks: TaskRecord[] = [];
      for (const taskId of affectedTaskIds) {
        const task = this.getTask(taskId);
        if (!task || task.status !== "waiting_interaction") continue;
        if (this.listInteractions({ taskId, status: "pending" }).length === 0) {
          expiredTasks.push(task);
        }
      }
      return expiredTasks;
    });
  }

  // --- Inbox ---
  enqueueInbox(input: {
    sessionId: string;
    source: InboxSource;
    eventType: string;
    dedupeKey: string;
    payload: unknown;
  }): { record: InboxRecord; inserted: boolean } {
    const id = createId("inb");
    const now = nowIso();
    const res = this.db.sqlite
      .prepare(
        `INSERT OR IGNORE INTO inbox (id, session_id, source, event_type, dedupe_key, payload_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'unread', ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.source,
        input.eventType,
        input.dedupeKey,
        JSON.stringify(input.payload),
        now,
      );
    if (res.changes > 0) {
      const row = this.db.sqlite.prepare(`SELECT * FROM inbox WHERE id = ?`).get(id) as Record<
        string,
        unknown
      >;
      return { record: mapInbox(row), inserted: true };
    }
    const existing = this.db.sqlite
      .prepare(`SELECT * FROM inbox WHERE dedupe_key = ?`)
      .get(input.dedupeKey) as Record<string, unknown>;
    return { record: mapInbox(existing), inserted: false };
  }

  getInbox(id: string): InboxRecord | null {
    const row = this.db.sqlite.prepare(`SELECT * FROM inbox WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapInbox(row) : null;
  }

  listInbox(filter?: { sessionId?: string; status?: InboxStatus }): InboxRecord[] {
    const conds: string[] = [];
    const args: string[] = [];
    if (filter?.sessionId) {
      conds.push("session_id = ?");
      args.push(filter.sessionId);
    }
    if (filter?.status) {
      conds.push("status = ?");
      args.push(filter.status);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = this.db.sqlite
      .prepare(`SELECT * FROM inbox ${where} ORDER BY created_at ASC`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map(mapInbox);
  }

  markInboxStatus(ids: string[], status: InboxStatus): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => "?").join(",");
    this.db.sqlite
      .prepare(`UPDATE inbox SET status = ? WHERE id IN (${placeholders})`)
      .run(status, ...ids);
  }

  // --- Outbox ---
  enqueueOutbox(
    taskId: string,
    channel: string,
    payload: unknown,
    dedupeKey?: string,
  ): OutboxRecord {
    const id = createId("out");
    const now = nowIso();
    if (dedupeKey) {
      const res = this.db.sqlite
        .prepare(
          `INSERT OR IGNORE INTO outbox (id, task_id, channel, payload_json, status, attempts, created_at, dedupe_key)
           VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`,
        )
        .run(id, taskId, channel, JSON.stringify(payload), now, dedupeKey);
      if (Number(res.changes) === 0) {
        const existing = this.db.sqlite
          .prepare(`SELECT * FROM outbox WHERE dedupe_key = ?`)
          .get(dedupeKey) as Record<string, unknown>;
        return mapOutbox(existing);
      }
    } else {
      this.db.sqlite
        .prepare(
          `INSERT INTO outbox (id, task_id, channel, payload_json, status, attempts, created_at)
           VALUES (?, ?, ?, ?, 'pending', 0, ?)`,
        )
        .run(id, taskId, channel, JSON.stringify(payload), now);
    }
    const row = this.db.sqlite.prepare(`SELECT * FROM outbox WHERE id = ?`).get(id) as Record<
      string,
      unknown
    >;
    return mapOutbox(row);
  }

  listPendingOutbox(now = nowIso()): OutboxRecord[] {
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
    const ts = nowIso();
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
    const ts = nowIso();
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

  // --- MCP Tool Execution History (BlobStore-backed for >8KB outputs) ---
  saveMcpToolHistory(input: {
    userId?: string;
    serverId: string;
    toolName: string;
    args: unknown;
    result: unknown;
    isError?: boolean;
    durationMs?: number;
    maxUnpinned?: number;
  }): {
    id: string;
    serverId: string;
    toolName: string;
    args: unknown;
    result: unknown;
    isError: boolean;
    durationMs: number;
    pinned: boolean;
    createdAt: string;
  } {
    const userId = input.userId ?? DEFAULT_USER_ID;
    const id = createId("mth");
    const now = nowIso();
    const maxUnpinned = input.maxUnpinned ?? 30;
    const ext = this.blobs.maybeExternalize(input.result);
    const storedResult = ext.blobRef ? { blobRef: ext.blobRef } : input.result;

    this.db.tx(() => {
      this.db.sqlite
        .prepare(
          `INSERT INTO mcp_tool_history (id, user_id, server_id, tool_name, args_json, result_json, is_error, duration_ms, pinned, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(
          id,
          userId,
          input.serverId,
          input.toolName,
          JSON.stringify(input.args ?? {}),
          JSON.stringify(storedResult ?? null),
          input.isError ? 1 : 0,
          Math.max(0, Math.round(input.durationMs ?? 0)),
          now,
        );
      // Evict oldest unpinned entries beyond cap; pinned entries are never evicted.
      this.db.sqlite
        .prepare(
          `DELETE FROM mcp_tool_history
           WHERE id IN (
             SELECT id FROM mcp_tool_history
             WHERE user_id = ? AND server_id = ? AND tool_name = ? AND pinned = 0
             ORDER BY created_at DESC
             LIMIT -1 OFFSET ?
           )`,
        )
        .run(userId, input.serverId, input.toolName, maxUnpinned);
    });

    return {
      id,
      serverId: input.serverId,
      toolName: input.toolName,
      args: input.args ?? {},
      result: input.result,
      isError: Boolean(input.isError),
      durationMs: Math.max(0, Math.round(input.durationMs ?? 0)),
      pinned: false,
      createdAt: now,
    };
  }

  listMcpToolHistory(filter: { userId?: string; serverId: string; toolName: string }): Array<{
    id: string;
    serverId: string;
    toolName: string;
    args: unknown;
    result: unknown;
    isError: boolean;
    durationMs: number;
    pinned: boolean;
    createdAt: string;
  }> {
    const userId = filter.userId ?? DEFAULT_USER_ID;
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM mcp_tool_history
         WHERE user_id = ? AND server_id = ? AND tool_name = ?
         ORDER BY pinned DESC, created_at DESC`,
      )
      .all(userId, filter.serverId, filter.toolName) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      let result: unknown = r.result_json ? JSON.parse(r.result_json as string) : null;
      if (result && typeof result === "object" && "blobRef" in result) {
        const ref = (result as { blobRef: BlobRef }).blobRef;
        try {
          const text = this.blobs.readText(ref);
          result = ref.contentType === "application/json" ? JSON.parse(text) : text;
        } catch {
          result = ref.preview;
        }
      }
      return {
        id: r.id as string,
        serverId: r.server_id as string,
        toolName: r.tool_name as string,
        args: JSON.parse(r.args_json as string),
        result,
        isError: Boolean(r.is_error),
        durationMs: Number(r.duration_ms ?? 0),
        pinned: Boolean(r.pinned),
        createdAt: r.created_at as string,
      };
    });
  }

  toggleMcpToolHistoryPin(id: string, userId = DEFAULT_USER_ID): { id: string; pinned: boolean } {
    const row = this.db.sqlite
      .prepare(`SELECT id, pinned FROM mcp_tool_history WHERE id = ? AND user_id = ?`)
      .get(id, userId) as { id: string; pinned: number } | undefined;
    if (!row) throw new NangoError("NOT_FOUND", `History entry not found: ${id}`);
    const next = row.pinned ? 0 : 1;
    this.db.sqlite.prepare(`UPDATE mcp_tool_history SET pinned = ? WHERE id = ?`).run(next, id);
    return { id, pinned: Boolean(next) };
  }

  deleteMcpToolHistory(id: string, userId = DEFAULT_USER_ID): void {
    const res = this.db.sqlite
      .prepare(`DELETE FROM mcp_tool_history WHERE id = ? AND user_id = ?`)
      .run(id, userId);
    if (res.changes === 0) throw new NangoError("NOT_FOUND", `History entry not found: ${id}`);
  }

  updateMcpToolHistoryResult(
    id: string,
    userId: string,
    patch: { result: unknown; isError?: boolean; durationMs: number },
  ): void {
    const ext = this.blobs.maybeExternalize(patch.result);
    const storedResult = ext.blobRef ? { blobRef: ext.blobRef } : patch.result;
    const res = this.db.sqlite
      .prepare(
        `UPDATE mcp_tool_history SET result_json = ?, is_error = ?, duration_ms = ? WHERE id = ? AND user_id = ?`,
      )
      .run(
        JSON.stringify(storedResult ?? null),
        patch.isError ? 1 : 0,
        Math.max(0, Math.round(patch.durationMs)),
        id,
        userId,
      );
    if (res.changes === 0) throw new NangoError("NOT_FOUND", `History entry not found: ${id}`);
  }

  // --- Cross-Session Episodic Search (SQLite FTS5 trigram index over text.message) ---
  searchSessionMessages(opts: {
    userId: string;
    query?: string;
    fromIso?: string;
    toIso?: string;
    excludeSessionId?: string;
    limit?: number;
  }): Array<{
    sessionId: string;
    sessionTitle: string | null;
    agentId: string;
    eventId: string;
    role: string;
    createdAt: string;
    snippet: string;
  }> {
    const limit = Math.max(1, Math.min(20, opts.limit ?? 8));
    const tokens = (opts.query ?? "")
      .trim()
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);

    // Browse past sessions by time window when no keyword query is supplied.
    if (tokens.length === 0) {
      const msgConds: string[] = ["f.user_id = ?"];
      const args: Array<string | number> = [opts.userId];
      if (opts.excludeSessionId) {
        msgConds.push("f.session_id != ?");
        args.push(opts.excludeSessionId);
      }
      if (opts.fromIso) {
        msgConds.push("f.created_at >= ?");
        args.push(opts.fromIso);
      }
      if (opts.toIso) {
        msgConds.push("f.created_at < ?");
        args.push(opts.toIso);
      }
      args.push(limit);
      const rows = this.db.sqlite
        .prepare(
          `SELECT f.session_id, s.title AS session_title, s.active_agent_id AS agent_id,
                  f.event_id, f.role, f.created_at, f.text
           FROM session_message_fts f
           JOIN session s ON s.id = f.session_id
           WHERE ${msgConds.join(" AND ")}
           GROUP BY f.session_id
           HAVING f.created_at = MAX(f.created_at)
           ORDER BY f.created_at DESC
           LIMIT ?`,
        )
        .all(...args) as Array<Record<string, unknown>>;
      return rows.map((r) => {
        const full = String(r.text ?? "")
          .replace(/\s+/g, " ")
          .trim();
        return {
          sessionId: String(r.session_id),
          sessionTitle: (r.session_title as string | null) ?? null,
          agentId: String(r.agent_id),
          eventId: String(r.event_id ?? ""),
          role: String(r.role ?? "user"),
          createdAt: String(r.created_at),
          snippet: full.length > 180 ? `${full.slice(0, 180)}…` : full,
        };
      });
    }

    const ftsTokens = tokens.filter((t) => t.length >= 3);
    const shortTokens = tokens.filter((t) => t.length < 3);

    const conds: string[] = ["f.user_id = ?"];
    const args: Array<string | number> = [opts.userId];
    if (opts.excludeSessionId) {
      conds.push("f.session_id != ?");
      args.push(opts.excludeSessionId);
    }
    if (opts.fromIso) {
      conds.push("f.created_at >= ?");
      args.push(opts.fromIso);
    }
    if (opts.toIso) {
      conds.push("f.created_at < ?");
      args.push(opts.toIso);
    }
    if (ftsTokens.length > 0) {
      const ftsQuery = ftsTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
      conds.push("session_message_fts MATCH ?");
      args.push(ftsQuery);
    }
    for (const st of shortTokens) {
      const escaped = st.replace(/[\\%_]/g, "\\$&");
      conds.push("lower(f.text) LIKE lower(?) ESCAPE '\\'");
      args.push(`%${escaped}%`);
    }

    const orderBy =
      ftsTokens.length > 0 ? "bm25(session_message_fts), f.created_at DESC" : "f.created_at DESC";
    args.push(limit);

    const rows = this.db.sqlite
      .prepare(
        `SELECT f.event_id, f.session_id, f.role, f.created_at, f.text,
                s.title AS session_title, s.active_agent_id AS agent_id
         FROM session_message_fts f
         JOIN session s ON s.id = f.session_id
         WHERE ${conds.join(" AND ")}
         ORDER BY ${orderBy}
         LIMIT ?`,
      )
      .all(...args) as Array<Record<string, unknown>>;

    const firstToken = tokens[0]!.toLowerCase();
    return rows.map((r) => {
      const full = String(r.text ?? "")
        .replace(/\s+/g, " ")
        .trim();
      const idx = full.toLowerCase().indexOf(firstToken);
      let snippet: string;
      if (full.length <= 180) {
        snippet = full;
      } else if (idx >= 0) {
        const start = Math.max(0, idx - 60);
        const end = Math.min(full.length, start + 180);
        snippet = `${start > 0 ? "…" : ""}${full.slice(start, end)}${end < full.length ? "…" : ""}`;
      } else {
        snippet = `${full.slice(0, 180)}…`;
      }
      return {
        sessionId: String(r.session_id),
        sessionTitle: (r.session_title as string | null) ?? null,
        agentId: String(r.agent_id),
        eventId: String(r.event_id),
        role: String(r.role),
        createdAt: String(r.created_at),
        snippet,
      };
    });
  }

  getSessionMessageContext(opts: {
    userId: string;
    sessionId: string;
    eventId?: string;
    window?: number;
  }): {
    sessionId: string;
    title: string | null;
    agentId: string;
    messages: Array<{ eventId: string; role: string; text: string; createdAt: string }>;
  } {
    const session = this.assertSessionOwner(opts.sessionId, opts.userId);
    const allEvents = this.listSessionEvents(session.id);
    const msgs: Array<{ eventId: string; role: string; text: string; createdAt: string }> = [];
    for (const ev of allEvents) {
      if (ev.eventType !== "text.message" || !ev.payload || typeof ev.payload !== "object")
        continue;
      const p = ev.payload as { role?: unknown; text?: unknown };
      if ((p.role === "user" || p.role === "assistant") && typeof p.text === "string") {
        const text = p.text.length > 2_000 ? `${p.text.slice(0, 2_000)}…` : p.text;
        msgs.push({ eventId: ev.id, role: p.role, text, createdAt: ev.createdAt });
      }
    }
    const win = Math.max(1, Math.min(10, opts.window ?? 3));
    let sliced = msgs;
    if (opts.eventId) {
      const idx = msgs.findIndex((m) => m.eventId === opts.eventId);
      if (idx >= 0) {
        sliced = msgs.slice(Math.max(0, idx - win), Math.min(msgs.length, idx + win + 1));
      } else {
        sliced = msgs.slice(-(win * 2));
      }
    } else {
      sliced = msgs.slice(-(win * 2));
    }
    return {
      sessionId: session.id,
      title: session.title,
      agentId: session.activeAgentId,
      messages: sliced,
    };
  }

  // Rebuild disposable FTS5 index from run_event source of truth.
  rebuildSessionSearchIndex(): number {
    this.db.tx(() => {
      this.db.sqlite.exec(`DELETE FROM session_message_fts;`);
      this.db.sqlite.exec(`
        INSERT INTO session_message_fts (event_id, session_id, user_id, role, created_at, text)
        SELECT
          e.id,
          t.session_id,
          s.user_id,
          json_extract(e.payload_json, '$.role'),
          e.created_at,
          json_extract(e.payload_json, '$.text')
        FROM run_event e
        JOIN run r ON r.id = e.run_id
        JOIN task t ON t.id = r.task_id
        JOIN session s ON s.id = t.session_id
        WHERE e.event_type = 'text.message'
          AND json_extract(e.payload_json, '$.role') IN ('user', 'assistant')
          AND length(trim(COALESCE(json_extract(e.payload_json, '$.text'), ''))) > 0;
      `);
    });
    const row = this.db.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM session_message_fts`).get() as {
      cnt: number;
    };
    return row.cnt;
  }

  // Export readable transcript on demand.
  exportSessionMarkdown(sessionId: string): string {
    const session = this.getSessionOrThrow(sessionId);
    const tasks = this.listTasks({ sessionId });
    const lines = [
      `# Session ${session.id}`,
      "",
      `- Active agent: \`${session.activeAgentId}\``,
      `- State: \`${session.state}\``,
      "",
    ];
    for (const t of tasks) {
      lines.push(`## Task: ${t.title} (\`${t.status}\`)`, "", `> ${t.goal}`, "");
      const events = this.listTaskEvents(t.id);
      for (const e of events) {
        const p = e.payload as Record<string, unknown>;
        if (e.eventType === "text.message") {
          lines.push(`**${String(p.role)}**: ${String(p.text)}`, "");
        } else if (e.eventType === "tool.call") {
          lines.push(`- Tool call \`${String(p.toolName)}\`: \`${JSON.stringify(p.args)}\``);
        } else if (e.eventType === "tool.result") {
          const ref = p.blobRef as BlobRef | undefined;
          const summary = ref ? `${ref.preview} (blob: ${ref.path})` : JSON.stringify(p.result);
          lines.push(`- Tool result \`${String(p.toolName)}\`: \`${summary}\``);
        }
      }
      if (t.outcomeSummary) lines.push("", `**Summary**: ${t.outcomeSummary}`, "");
    }
    return lines.join("\n");
  }
}
