/**
 * Pure helpers for `NangoToolCallGroup` (approval matching, Nango-aware
 * failure counting, and summary line formatting). Kept React- and
 * CopilotKit-free so unit tests run directly in Node.
 */

import { detectToolResultStatus } from "@/lib/copilot/detect-tool-result-status";

export interface GroupToolCallEntry {
  toolCall: {
    id: string;
    function: {
      name: string;
      arguments: string;
    };
  };
  toolMessage?: {
    content?: unknown;
    error?: string;
  };
}

export interface GroupPendingApproval {
  toolCallId?: string;
  toolName: string;
  args?: unknown;
}

export type ToolCallGroupStatus = "approval" | "running" | "failed" | "done";

export interface ToolCallGroupSummary {
  status: ToolCallGroupStatus;
  current: GroupToolCallEntry | undefined;
  currentPreview: string | undefined;
  failedCount: number;
  pendingApprovalCount: number;
  namesLabel: string;
}

function stableArgsEqual(rawArguments: string, approvalArgs: unknown): boolean {
  try {
    return JSON.stringify(JSON.parse(rawArguments)) === JSON.stringify(approvalArgs);
  } catch {
    return false;
  }
}

/**
 * Matches a group call entry against a pending approval record.
 * Mirrors `useToolApproval`: when `toolCallId` is present, never falls back
 * to `toolName` so historical calls of the same tool never false-positive.
 */
export function matchesPendingApproval(
  entry: GroupToolCallEntry,
  approval: GroupPendingApproval,
): boolean {
  if (approval.toolCallId) {
    return approval.toolCallId === entry.toolCall.id;
  }
  if (entry.toolMessage || approval.toolName !== entry.toolCall.function.name) {
    return false;
  }
  if (approval.args === undefined) return true;
  return stableArgsEqual(entry.toolCall.function.arguments, approval.args);
}

export function countPendingApprovals(
  calls: readonly GroupToolCallEntry[],
  pendingApprovals: readonly GroupPendingApproval[],
): number {
  if (pendingApprovals.length === 0 || calls.length === 0) return 0;
  let count = 0;
  for (const call of calls) {
    if (pendingApprovals.some((approval) => matchesPendingApproval(call, approval))) {
      count += 1;
    }
  }
  return count;
}

/**
 * Recognises both AG-UI protocol errors (`toolMessage.error`) and Nango's
 * structured failure envelopes (`{ isError: true }`, `{ ok: false }`,
 * non-zero `exitCode`) produced by `wrapToolExecute`.
 */
export function isToolCallFailed(entry: GroupToolCallEntry): boolean {
  if (!entry.toolMessage) return false;
  if (entry.toolMessage.error) return true;
  const content = entry.toolMessage.content;
  if (typeof content !== "string") return false;
  return detectToolResultStatus(content) === "failure";
}

/** First non-empty string argument value, normalised to a single line. */
export function extractToolArgumentPreview(rawArguments: string): string | undefined {
  if (!rawArguments) return undefined;
  try {
    const parsed: unknown = JSON.parse(rawArguments);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    for (const value of Object.values(parsed as Record<string, unknown>)) {
      if (typeof value === "string") {
        const cleaned = value.trim().replace(/\s+/g, " ");
        if (cleaned.length > 0) return cleaned;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Formats unique tool names in first-seen order, e.g. `read_file ×2, grep_files`. */
export function formatGroupToolNames(calls: readonly GroupToolCallEntry[]): string {
  const counts = new Map<string, number>();
  for (const { toolCall } of calls) {
    const name = toolCall.function.name;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts]
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .join(", ");
}

export function summarizeToolCallGroup(
  calls: readonly GroupToolCallEntry[],
  isActive: boolean,
  pendingApprovals: readonly GroupPendingApproval[],
): ToolCallGroupSummary {
  const pendingApprovalCount = countPendingApprovals(calls, pendingApprovals);
  const current = isActive ? calls.find((call) => !call.toolMessage) : undefined;
  let failedCount = 0;
  for (const call of calls) {
    if (isToolCallFailed(call)) failedCount += 1;
  }

  const status: ToolCallGroupStatus =
    pendingApprovalCount > 0
      ? "approval"
      : current
        ? "running"
        : failedCount > 0
          ? "failed"
          : "done";

  return {
    status,
    current,
    currentPreview: current
      ? extractToolArgumentPreview(current.toolCall.function.arguments)
      : undefined,
    failedCount,
    pendingApprovalCount,
    namesLabel: formatGroupToolNames(calls),
  };
}
