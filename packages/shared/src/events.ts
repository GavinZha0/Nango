// Canonical event union. See docs/01-architecture/protocol-and-gateway.md.
import type { CanvasUpsertPayload } from "./canvas.js";
import type { SuggestedReplyOption } from "./contracts.js";

export interface EventEnvelope<T extends string = string, P = unknown> {
  type: T;
  runId: string;
  taskId: string;
  sessionId: string;
  userId?: string;
  stepNo: number;
  seq: number;
  timestamp: string;
  payload: P;
  raw?: unknown;
}

export type CanonicalEvent =
  | EventEnvelope<"run.started", { executorKind: string; agentId: string; attemptNo: number }>
  | EventEnvelope<"step.started", { stepNo: number }>
  | EventEnvelope<"reasoning.delta", { delta: string }>
  | EventEnvelope<"reasoning.message", { text: string; durationMs?: number }>
  | EventEnvelope<"text.delta", { delta: string }>
  | EventEnvelope<
      "text.message",
      { role: "user" | "assistant" | "system"; text: string; attachments?: MessageAttachment[] }
    >
  | EventEnvelope<
      "tool.call",
      { toolCallId: string; toolName: string; args: unknown; isRisky?: boolean }
    >
  | EventEnvelope<
      "tool.result",
      {
        toolCallId: string;
        toolName: string;
        ok: boolean;
        result: unknown;
        durationMs?: number;
        blobRef?: BlobRef;
      }
    >
  | EventEnvelope<"policy.denied", { toolCallId?: string; toolName: string; reason: string }>
  | EventEnvelope<
      "interaction.requested",
      { interactionId: string; kind: string; title: string; payload: unknown }
    >
  | EventEnvelope<
      "interaction.resolved",
      { interactionId: string; approved: boolean; decision: unknown }
    >
  | EventEnvelope<"plan.updated", { steps: PlanStep[] }>
  | EventEnvelope<
      "handoff.completed",
      { fromAgentId: string | null; toAgentId: string; summary: string }
    >
  | EventEnvelope<"inbox.injected", { inboxIds: string[]; count: number }>
  | EventEnvelope<
      "memory.updated",
      {
        target: "user" | "memory";
        action: "add" | "replace" | "remove";
        before: string;
        after: string;
        userId?: string;
        agentId: string;
        taskId: string;
      }
    >
  | EventEnvelope<
      "run.finished",
      {
        status: "completed" | "waiting" | "sleeping" | "interrupted";
        summary?: string;
        usage?: TokenUsage;
        metrics?: RunMetrics;
      }
    >
  | EventEnvelope<
      "run.failed",
      {
        error: string;
        code?: string;
        title?: string;
        hint?: string;
        statusCode?: number;
        retryable?: boolean;
        details?: string;
        metrics?: RunMetrics;
      }
    >
  | EventEnvelope<"ui.suggestions", { options: SuggestedReplyOption[]; multiple?: boolean }>
  | EventEnvelope<"canvas.upsert", CanvasUpsertPayload>
  | EventEnvelope<"custom", { name: string; data: unknown }>;

export interface MessageAttachment {
  name: string;
  mimeType: string;
  sizeBytes: number;
  blobPath: string;
}

export interface BlobRef {
  blobId: string;
  path: string;
  sha256: string;
  sizeBytes: number;
  preview: string;
  contentType: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface RunMetrics {
  strategyId: string;
  strategyVersion: string;
  durationMs: number;
  tokens: TokenUsage;
  toolCallCount: number;
  interventionCount: number;
  childTaskCount: number;
}

export interface PlanStep {
  id: string;
  title: string;
  goal?: string;
  status: "pending" | "running" | "done" | "failed" | "skipped";
  agentId?: string;
  taskId?: string;
  dependsOn?: string[];
  notes?: string;
}
