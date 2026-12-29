import type { PlanStep, TokenUsage } from "./events.js";

export const DEFAULT_USER_ID = "local";

export type SessionState = "idle" | "busy" | "sleeping";
export type SessionKind = "chat" | "internal";
export type ApprovalMode = "auto" | "never";
export type ApprovalModeSource = "agent" | "chat_override" | "inherited";
export type ToolRiskLevel = "low" | "high";

export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_interaction"
  | "sleeping"
  | "completed"
  | "failed"
  | "cancelled";

export type TaskStrategy = "react" | "plan_execute" | "supervisor" | "workflow" | "external";

export type DeliveryMode = "notify" | "join_all";

export type RunStatus =
  | "running"
  | "completed"
  | "waiting"
  | "sleeping"
  | "interrupted"
  | "crashed"
  | "failed"
  | "cancelled";

export type InteractionKind = "approval" | "question" | "choice" | "form" | "plan_confirm";
export type InteractionStatus = "pending" | "resolved" | "expired" | "cancelled";

export interface ChoiceOption {
  label: string;
  value?: string;
  description?: string;
}

export interface SuggestedReplyOption {
  label: string;
  value?: string;
}

export type InboxSource =
  | "user"
  | "task_result"
  | "cron"
  | "heartbeat"
  | "trigger"
  | "interaction"
  | "steering"
  | "followup";

export type InboxStatus = "unread" | "injected" | "consumed";
export type OutboxStatus = "pending" | "sent" | "failed";

export interface WaitForCondition {
  eventTypes: string[];
  source?: InboxSource;
  timeoutAt?: string;
  meta?: Record<string, unknown>;
}

export interface SessionRecord {
  id: string;
  userId: string;
  kind: SessionKind;
  activeAgentId: string;
  title: string | null;
  pinned: boolean;
  state: SessionState;
  workingDir: string | null;
  timezone?: string | null;
  handoffSummary: string | null;
  compactionSummary: string | null;
  compactedBeforeEventId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskRecord {
  id: string;
  sessionId: string;
  parentTaskId: string | null;
  scheduleId: string | null;
  agentId: string | null;
  executorKind: string | null;
  title: string;
  goal: string;
  input: unknown | null;
  strategy: TaskStrategy;
  plan: PlanStep[] | null;
  joinGroupId: string | null;
  deliveryMode: DeliveryMode;
  waitFor: WaitForCondition | null;
  wakeReceiptId?: string | null;
  workingDir: string | null;
  unattended: boolean;
  approvalMode?: ApprovalMode | null;
  approvalModeSource?: ApprovalModeSource | null;
  clientRequestId?: string | null;
  status: TaskStatus;
  outcomeSummary: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface ExternalRunRef {
  readonly kind: string;
  readonly remoteTaskId: string;
  readonly endpoint: string;
  readonly contextId?: string;
  readonly cursor?: string;
  readonly pollEventType?: string;
  readonly meta?: Record<string, unknown>;
}

export interface RunRecord {
  id: string;
  taskId: string;
  executorKind: string;
  agentId: string;
  attemptNo: number;
  stepCursor: number;
  usage: TokenUsage | null;
  externalRef?: ExternalRunRef | null;
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
}

export interface RunEventRecord {
  id: string;
  runId: string;
  stepNo: number;
  seq: number;
  eventType: string;
  payload: unknown;
  raw: unknown | null;
  createdAt: string;
}

export interface InteractionRecord {
  id: string;
  taskId: string;
  runId: string;
  toolCallId: string | null;
  kind: InteractionKind;
  title: string;
  payload: unknown;
  decision: unknown | null;
  status: InteractionStatus;
  expiresAt: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface InboxRecord {
  id: string;
  sessionId: string;
  source: InboxSource;
  eventType: string;
  dedupeKey: string;
  payload: unknown;
  status: InboxStatus;
  createdAt: string;
}

export interface OutboxRecord {
  id: string;
  taskId: string;
  channel: string;
  payload: unknown;
  status: OutboxStatus;
  attempts: number;
  nextRetryAt: string | null;
  lastError: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface ScheduleStateRecord {
  scheduleId: string;
  lastFiredAt: string | null;
  lastTaskId: string | null;
  lastError: string | null;
  updatedAt: string;
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}
