// 7-table SQLite schema & row mappers. See docs/02-kernel/state-machine-and-recovery.md.
import {
  DEFAULT_USER_ID,
  type ApprovalMode,
  type ApprovalModeSource,
  type DeliveryMode,
  type ExternalRunRef,
  type InboxRecord,
  type InboxSource,
  type InboxStatus,
  type InteractionKind,
  type InteractionRecord,
  type InteractionStatus,
  type OutboxRecord,
  type OutboxStatus,
  type RunEventRecord,
  type RunRecord,
  type RunStatus,
  type ScheduleStateRecord,
  type SessionKind,
  type SessionRecord,
  type SessionState,
  type TaskRecord,
  type TaskStatus,
  type TaskStrategy,
  type WaitForCondition,
} from "@nango/shared";
import type { PlanStep, TokenUsage } from "@nango/shared";

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'local',
  kind TEXT NOT NULL DEFAULT 'chat',
  active_agent_id TEXT NOT NULL,
  title TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'idle',
  working_dir TEXT,
  handoff_summary TEXT,
  compaction_summary TEXT,
  compacted_before_event_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_user_updated ON session(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS task (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  parent_task_id TEXT REFERENCES task(id) ON DELETE SET NULL,
  schedule_id TEXT,
  agent_id TEXT,
  executor_kind TEXT,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  input_json TEXT,
  strategy TEXT NOT NULL DEFAULT 'react',
  plan_json TEXT,
  join_group_id TEXT,
  delivery_mode TEXT NOT NULL DEFAULT 'notify',
  wait_for_json TEXT,
  wake_receipt_id TEXT,
  working_dir TEXT,
  unattended INTEGER NOT NULL DEFAULT 0,
  approval_mode TEXT,
  approval_mode_source TEXT,
  client_request_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  outcome_summary TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_session_status ON task(session_id, status);
CREATE INDEX IF NOT EXISTS idx_task_join_group ON task(join_group_id) WHERE join_group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_task_parent ON task(parent_task_id) WHERE parent_task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_task_schedule ON task(schedule_id, created_at DESC) WHERE schedule_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_client_request
  ON task(session_id, client_request_id) WHERE client_request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS run (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  executor_kind TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  attempt_no INTEGER NOT NULL,
  step_cursor INTEGER NOT NULL DEFAULT 0,
  usage_json TEXT,
  external_ref_json TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_run_task ON run(task_id, attempt_no);
CREATE INDEX IF NOT EXISTS idx_run_status ON run(status);

CREATE TABLE IF NOT EXISTS run_event (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  step_no INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  raw_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_run_event_run_seq ON run_event(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_run_event_type_created ON run_event(event_type, created_at DESC);

CREATE TABLE IF NOT EXISTS interaction (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  tool_call_id TEXT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  decision_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  expires_at TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_interaction_status ON interaction(status);
CREATE INDEX IF NOT EXISTS idx_interaction_task ON interaction(task_id);

CREATE TABLE IF NOT EXISTS inbox (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  event_type TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unread',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbox_session_status ON inbox(session_id, status);

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  last_error TEXT,
  read_at TEXT,
  dedupe_key TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status, next_retry_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_dedupe_key
  ON outbox(dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS mcp_tool_history (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'local',
  server_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  result_json TEXT,
  is_error INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_history_lookup
  ON mcp_tool_history(user_id, server_id, tool_name, pinned DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS schedule_state (
  schedule_id TEXT PRIMARY KEY,
  last_fired_at TEXT,
  last_task_id TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS session_message_fts USING fts5(
  event_id UNINDEXED,
  session_id UNINDEXED,
  user_id UNINDEXED,
  role UNINDEXED,
  created_at UNINDEXED,
  text,
  tokenize = 'trigram'
);
`;

export interface SchemaMigration {
  readonly version: number;
  readonly sql: string;
}

// Forward-only SQLite migrations tracked via PRAGMA user_version (zero external ORM deps).
export const MIGRATIONS: readonly SchemaMigration[] = [
  { version: 1, sql: SCHEMA_SQL },
  { version: 2, sql: `ALTER TABLE session ADD COLUMN timezone TEXT;` },
  {
    version: 3,
    sql: `
CREATE TABLE IF NOT EXISTS security_audit_event (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'local',
  session_id TEXT,
  node_id TEXT NOT NULL,
  event_type TEXT NOT NULL DEFAULT 'guardrail.hit',
  action TEXT NOT NULL,
  rule_or_guard TEXT,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_security_audit_created ON security_audit_event(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_security_audit_user ON security_audit_event(user_id, created_at DESC);
`,
  },
  {
    version: 4,
    sql: `
ALTER TABLE interaction ADD COLUMN client_request_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_interaction_client_req
  ON interaction(client_request_id) WHERE client_request_id IS NOT NULL;
`,
  },
  {
    version: 5,
    sql: `
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  actor_user_id TEXT,
  actor_email TEXT,
  actor_name TEXT,
  target_type TEXT,
  target_id TEXT,
  outcome TEXT NOT NULL DEFAULT 'success',
  ip_address TEXT,
  user_agent TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_category ON audit_log(category, created_at DESC);
`,
  },
  {
    version: 6,
    sql: `
CREATE TABLE IF NOT EXISTS artifact (
  id TEXT PRIMARY KEY,
  folder TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  latest_version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  source_session_id TEXT,
  source_item_id TEXT,
  source_revision INTEGER,
  content_hash TEXT NOT NULL,
  UNIQUE(folder, slug)
);
CREATE INDEX IF NOT EXISTS idx_artifact_folder ON artifact(folder, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_artifact_source ON artifact(source_session_id, source_item_id)
  WHERE source_session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS artifact_version (
  artifact_id TEXT NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  provenance_json TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  PRIMARY KEY(artifact_id, version)
);
`,
  },
  {
    version: 7,
    sql: `
-- No FK CASCADE on artifact(id) so rebuildable artifact index reconciliation preserves active shares.
CREATE TABLE IF NOT EXISTS artifact_share (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  view_count INTEGER NOT NULL DEFAULT 0,
  last_viewed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_artifact_share_artifact
  ON artifact_share(artifact_id, created_at DESC);
`,
  },
];

export const CURRENT_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

type Row = Record<string, unknown>;

const parseJson = <T>(val: unknown): T | null =>
  typeof val === "string" ? (JSON.parse(val) as T) : null;

export function mapSession(r: Row): SessionRecord {
  return {
    id: r.id as string,
    userId: (r.user_id as string | undefined) ?? DEFAULT_USER_ID,
    kind: (r.kind as SessionKind) ?? "chat",
    activeAgentId: r.active_agent_id as string,
    title: (r.title as string | null) ?? null,
    pinned: Boolean(r.pinned),
    state: r.state as SessionState,
    workingDir: (r.working_dir as string | null) ?? null,
    timezone: (r.timezone as string | null) ?? null,
    handoffSummary: (r.handoff_summary as string | null) ?? null,
    compactionSummary: (r.compaction_summary as string | null) ?? null,
    compactedBeforeEventId: (r.compacted_before_event_id as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

export function mapTask(r: Row): TaskRecord {
  return {
    id: r.id as string,
    sessionId: r.session_id as string,
    parentTaskId: (r.parent_task_id as string | null) ?? null,
    scheduleId: (r.schedule_id as string | null) ?? null,
    agentId: (r.agent_id as string | null) ?? null,
    executorKind: (r.executor_kind as string | null) ?? null,
    title: r.title as string,
    goal: r.goal as string,
    input: parseJson<unknown>(r.input_json),
    strategy: r.strategy as TaskStrategy,
    plan: parseJson<PlanStep[]>(r.plan_json),
    joinGroupId: (r.join_group_id as string | null) ?? null,
    deliveryMode: r.delivery_mode as DeliveryMode,
    waitFor: parseJson<WaitForCondition>(r.wait_for_json),
    wakeReceiptId: (r.wake_receipt_id as string | null) ?? null,
    workingDir: (r.working_dir as string | null) ?? null,
    unattended: Boolean(r.unattended),
    approvalMode: (r.approval_mode as ApprovalMode | null) ?? null,
    approvalModeSource: (r.approval_mode_source as ApprovalModeSource | null) ?? null,
    clientRequestId: (r.client_request_id as string | null) ?? null,
    status: r.status as TaskStatus,
    outcomeSummary: (r.outcome_summary as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
    completedAt: (r.completed_at as string | null) ?? null,
  };
}

export function mapRun(r: Row): RunRecord {
  return {
    id: r.id as string,
    taskId: r.task_id as string,
    executorKind: r.executor_kind as string,
    agentId: r.agent_id as string,
    attemptNo: Number(r.attempt_no),
    stepCursor: Number(r.step_cursor),
    usage: parseJson<TokenUsage>(r.usage_json),
    externalRef: parseJson<ExternalRunRef>(r.external_ref_json),
    status: r.status as RunStatus,
    startedAt: r.started_at as string,
    finishedAt: (r.finished_at as string | null) ?? null,
    error: (r.error as string | null) ?? null,
  };
}

export function mapRunEvent(r: Row): RunEventRecord {
  return {
    id: r.id as string,
    runId: r.run_id as string,
    stepNo: Number(r.step_no),
    seq: Number(r.seq),
    eventType: r.event_type as string,
    payload: JSON.parse(r.payload_json as string),
    raw: parseJson<unknown>(r.raw_json),
    createdAt: r.created_at as string,
  };
}

export function mapInteraction(r: Row): InteractionRecord {
  return {
    id: r.id as string,
    taskId: r.task_id as string,
    runId: r.run_id as string,
    toolCallId: (r.tool_call_id as string | null) ?? null,
    kind: r.kind as InteractionKind,
    title: r.title as string,
    payload: JSON.parse(r.payload_json as string),
    decision: parseJson<unknown>(r.decision_json),
    status: r.status as InteractionStatus,
    expiresAt: (r.expires_at as string | null) ?? null,
    createdAt: r.created_at as string,
    resolvedAt: (r.resolved_at as string | null) ?? null,
  };
}

export function mapInbox(r: Row): InboxRecord {
  return {
    id: r.id as string,
    sessionId: r.session_id as string,
    source: r.source as InboxSource,
    eventType: r.event_type as string,
    dedupeKey: r.dedupe_key as string,
    payload: JSON.parse(r.payload_json as string),
    status: r.status as InboxStatus,
    createdAt: r.created_at as string,
  };
}

export function mapScheduleState(r: Row): ScheduleStateRecord {
  return {
    scheduleId: r.schedule_id as string,
    lastFiredAt: (r.last_fired_at as string | null) ?? null,
    lastTaskId: (r.last_task_id as string | null) ?? null,
    lastError: (r.last_error as string | null) ?? null,
    updatedAt: r.updated_at as string,
  };
}

export function mapOutbox(r: Row): OutboxRecord {
  return {
    id: r.id as string,
    taskId: r.task_id as string,
    channel: r.channel as string,
    payload: JSON.parse(r.payload_json as string),
    status: r.status as OutboxStatus,
    attempts: Number(r.attempts),
    nextRetryAt: (r.next_retry_at as string | null) ?? null,
    lastError: (r.last_error as string | null) ?? null,
    readAt: (r.read_at as string | null) ?? null,
    createdAt: r.created_at as string,
  };
}
