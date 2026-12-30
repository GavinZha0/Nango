// Atomic SQLite persistence for all 7 kernel tables.
import type {
  ApprovalMode,
  ApprovalModeSource,
  AuditLogCategory,
  AuditLogListDto,
  AuditLogOutcome,
  AuditLogRecordDto,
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
  mapSession,
  mapTask,
} from "./db/schema.js";
import { SessionHistoryStore } from "./store/history.js";
import { McpHistoryStore } from "./store/mcp-history.js";
import { OutboxStore } from "./store/outbox.js";
import { ScheduleStateStore } from "./store/schedules.js";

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
  readonly schedules: ScheduleStateStore;
  readonly notifications: OutboxStore;
  readonly mcpHistory: McpHistoryStore;
  readonly history: SessionHistoryStore;

  constructor(db: KernelDb, blobs: BlobStore) {
    this.db = db;
    this.blobs = blobs;
    this.schedules = new ScheduleStateStore(db);
    this.notifications = new OutboxStore(db);
    this.mcpHistory = new McpHistoryStore(db, blobs);
    this.history = new SessionHistoryStore(db, this);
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

  assertTaskOwner(taskId: string, userId: string): TaskRecord {
    const t = this.getTaskOrThrow(taskId);
    this.assertSessionOwner(t.sessionId, userId);
    return t;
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
      timezone?: string | null;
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
    if (patch.timezone !== undefined) {
      sets.push("timezone = ?");
      args.push(patch.timezone);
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

  getInteractionByClientRequestId(clientRequestId: string): InteractionRecord | null {
    const row = this.db.sqlite
      .prepare(`SELECT * FROM interaction WHERE client_request_id = ?`)
      .get(clientRequestId) as Record<string, unknown> | undefined;
    return row ? mapInteraction(row) : null;
  }

  resolveInteraction(
    id: string,
    decision: unknown,
    clientRequestId?: string | null,
  ): InteractionRecord {
    const existing = this.getInteractionOrThrow(id);
    if (existing.status !== "pending") {
      throw new NangoError("INVALID_STATE", `Interaction ${id} is already ${existing.status}`);
    }
    const now = nowIso();
    this.db.sqlite
      .prepare(
        `UPDATE interaction
         SET status = 'resolved',
             decision_json = ?,
             resolved_at = ?,
             client_request_id = COALESCE(client_request_id, ?)
         WHERE id = ?`,
      )
      .run(JSON.stringify(decision), now, clientRequestId ?? null, id);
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

  // --- Outbox write (core transactional intent; read/delivery lives on store.notifications) ---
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

  // --- Platform Audit Log (auth & future resource CRUD events) ---
  recordAuditLog(input: {
    category: AuditLogCategory;
    action: string;
    actorUserId?: string | null;
    actorEmail?: string | null;
    actorName?: string | null;
    targetType?: string | null;
    targetId?: string | null;
    outcome?: AuditLogOutcome;
    ipAddress?: string | null;
    userAgent?: string | null;
    detail?: string | null;
  }): AuditLogRecordDto {
    const id = createId("aud");
    const now = nowIso();
    const outcome: AuditLogOutcome = input.outcome ?? "success";
    this.db.sqlite
      .prepare(
        `INSERT INTO audit_log
           (id, category, action, actor_user_id, actor_email, actor_name,
            target_type, target_id, outcome, ip_address, user_agent, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.category,
        input.action,
        input.actorUserId ?? null,
        input.actorEmail ?? null,
        input.actorName ?? null,
        input.targetType ?? null,
        input.targetId ?? null,
        outcome,
        input.ipAddress ?? null,
        input.userAgent ?? null,
        input.detail ?? null,
        now,
      );
    return {
      id,
      category: input.category,
      action: input.action,
      actorUserId: input.actorUserId ?? null,
      actorEmail: input.actorEmail ?? null,
      actorName: input.actorName ?? null,
      targetType: input.targetType ?? null,
      targetId: input.targetId ?? null,
      outcome,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      detail: input.detail ?? null,
      createdAt: now,
    };
  }

  listAuditLogs(filter?: {
    category?: AuditLogCategory;
    action?: string;
    limit?: number;
    offset?: number;
  }): AuditLogListDto {
    const limit = Math.min(200, Math.max(1, Math.floor(filter?.limit ?? 50)));
    const offset = Math.max(0, Math.floor(filter?.offset ?? 0));
    const conds: string[] = [];
    const args: Array<string | number> = [];
    if (filter?.category) {
      conds.push("category = ?");
      args.push(filter.category);
    }
    if (filter?.action) {
      conds.push("action = ?");
      args.push(filter.action);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const countRow = this.db.sqlite
      .prepare(`SELECT COUNT(*) AS c FROM audit_log ${where}`)
      .get(...args) as { c: number };
    const rows = this.db.sqlite
      .prepare(
        `SELECT * FROM audit_log ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset) as Array<Record<string, unknown>>;

    const items: AuditLogRecordDto[] = rows.map((r) => ({
      id: r.id as string,
      category: r.category as AuditLogCategory,
      action: r.action as string,
      actorUserId: (r.actor_user_id as string | null) ?? null,
      actorEmail: (r.actor_email as string | null) ?? null,
      actorName: (r.actor_name as string | null) ?? null,
      targetType: (r.target_type as string | null) ?? null,
      targetId: (r.target_id as string | null) ?? null,
      outcome: (r.outcome as AuditLogOutcome) ?? "success",
      ipAddress: (r.ip_address as string | null) ?? null,
      userAgent: (r.user_agent as string | null) ?? null,
      detail: (r.detail as string | null) ?? null,
      createdAt: r.created_at as string,
    }));

    return { items, total: Number(countRow?.c ?? 0), limit, offset };
  }
}
