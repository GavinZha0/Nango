import "server-only";

import crypto from "crypto";
import { eq } from "drizzle-orm";

import { db } from "@/lib/db";
import { SshServerTable } from "@/lib/db/schema";
import { recordEvent, readEvents } from "@/lib/runner/event-store";
import { subscribe, publish, type RunnerEvent } from "@/lib/runner/event-bus";
import { RunSequenceRegistry } from "./sequence-registry";
import { getConfigMs } from "@/lib/config";
import { recordInterceptionLog } from "@/lib/agent-pipeline/guardrail-service";
import type { ResolvedSshHostPolicy } from "@/lib/agent-pipeline/precheck.server";
import {
  buildMcpRiskMeta,
  evaluateToolRisk,
  type ToolRiskEvaluation,
} from "@/lib/agent-pipeline/risk-registry";
import type { McpToolCallMeta } from "@/lib/agent-pipeline/types";
import { childLogger } from "@/lib/observability/logger";

const log = childLogger({ component: "tool-approval" });

/** Default approval timeout fallback (seconds). Overridden by config key
 *  `agent.approval_timeout`. */
const DEFAULT_APPROVAL_TIMEOUT_S = 300;

interface ToolCallPayload {
  toolName?: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  content?: string;
}

interface SshArgs {
  serverName?: string;
  command?: string;
}

/**
 * Resolve the AG-UI toolCallId for the most recent call of `toolName`
 * within this run by reading the persisted `tool_call_chunk` events.
 *
 * CONTRACT: `TOOL_CALL_END` (which writes `tool_call_chunk`) fires
 * BEFORE the AI SDK invokes `execute`, so the record is guaranteed to
 * exist by the time this runs inside a wrapped `execute`.  Returns ""
 * when the event is not found (first-run warm-up race, test harness).
 */
async function resolveToolCallId(runId: string, toolName: string): Promise<string> {
  try {
    const events = await readEvents(runId);
    // Walk backwards — the most recent chunk for this tool is what we want.
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev.type === "tool_call_chunk" && ev.payload && typeof ev.payload === "object") {
        const payload = ev.payload as ToolCallPayload;
        if (payload.toolName === toolName && payload.toolCallId) {
          return payload.toolCallId;
        }
      }
    }
  } catch (e) {
    log.warn({ runId, toolName, err: e }, "resolveToolCallId: failed to read events");
  }
  return "";
}

function matchSshApprovePatterns(
  command: string,
  serverName: string,
  patterns: readonly string[],
): boolean {
  for (const pattern of patterns) {
    if (!pattern) continue;
    try {
      if (new RegExp(pattern).test(command)) {
        log.info({ toolName: "run_ssh_command", command, pattern }, "auto approval triggered: ssh server specific pattern matched");
        return true;
      }
    } catch (regexErr) {
      // SECURITY: fail-closed — a malformed commandApprove regex must trigger approval rather than silently skipping it.
      log.warn({ serverName, pattern, err: regexErr }, "invalid commandApprove regex; failing closed to require approval");
      return true;
    }
  }
  return false;
}

export interface ApprovalDecision {
  needsApproval: boolean;
  risk: ToolRiskEvaluation;
  reason?: string;
}

/**
 * Single source of truth for whether a tool call requires human approval.
 * Shared by both interactive HITL (`runToolApprovalGate`) and G20 Headless
 * Deny (`toolApprovalMiddleware`) so headless runs never hang for timeout
 * or silently bypass `commandApprove`.
 */
export async function evaluateApprovalDecision(
  toolName: string,
  args: unknown,
  approvalMode: "always" | "auto" | "never",
  mcp?: McpToolCallMeta,
  sshPolicy?: ResolvedSshHostPolicy,
): Promise<ApprovalDecision> {
  const risk = evaluateToolRisk(
    toolName,
    args,
    buildMcpRiskMeta(mcp),
    "lenient",
    sshPolicy ? { sshHasAllowlist: sshPolicy.hasAllowlist } : undefined,
  );

  // SECURITY: dynamically escalated destructive commands (e.g. `rm -rf`, `Format-Volume`)
  // cannot be bypassed even when an agent runs in `never` approval mode.
  if (approvalMode === "never") {
    const escalatedCritical = risk.dynamicallyEscalated && risk.riskLevel === "critical";
    return {
      needsApproval: escalatedCritical,
      risk,
      reason: escalatedCritical ? risk.reason : undefined,
    };
  }
  if (approvalMode === "always") {
    return {
      needsApproval: true,
      risk,
      reason: "Agent approvalMode is 'always'",
    };
  }

  // Auto mode evaluation via Tool Risk Registry
  if (risk.requiresApproval) {
    log.info(
      { toolName, reason: risk.reason, riskLevel: risk.riskLevel },
      "auto approval triggered: tool risk registry evaluation",
    );
    return { needsApproval: true, risk, reason: risk.reason };
  }

  // Per-SSH-server commandApprove list matching
  if (toolName === "run_ssh_command" && args && typeof args === "object") {
    const sshArgs = args as SshArgs;
    const command = sshArgs.command;
    const serverName = sshArgs.serverName;
    if (typeof command === "string" && typeof serverName === "string") {
      if (sshPolicy) {
        if (sshPolicy.commandApprove && sshPolicy.commandApprove.length > 0) {
          const matched = matchSshApprovePatterns(command, serverName, sshPolicy.commandApprove);
          return {
            needsApproval: matched,
            risk,
            reason: matched ? "SSH server commandApprove pattern matched" : undefined,
          };
        }
        return { needsApproval: false, risk };
      }
      try {
        const servers = await db
          .select()
          .from(SshServerTable)
          .where(eq(SshServerTable.name, serverName))
          .limit(1);
        const server = servers[0] ?? null;
        if (server && server.commandApprove && Array.isArray(server.commandApprove)) {
          const matched = matchSshApprovePatterns(command, serverName, server.commandApprove);
          return {
            needsApproval: matched,
            risk,
            reason: matched ? "SSH server commandApprove pattern matched" : undefined,
          };
        }
      } catch (e) {
        log.error(
          { serverName, err: e },
          "failed to read SshServerTable for commandApprove checks; failing closed to require approval",
        );
        return {
          needsApproval: true,
          risk,
          reason: "Failed to verify SSH commandApprove policy (fail-closed)",
        };
      }
    }
  }

  return { needsApproval: false, risk };
}

/**
 * Suspend tool execution and wait for EventBus notification or timeout.
 * CONTRACT: resolves `false` on timeout (treat-as-rejected).
 */
async function waitForApproval(runId: string, approvalId: string, userId: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let resolved = false;

    const timeoutMs = getConfigMs("agent.approval_timeout", DEFAULT_APPROVAL_TIMEOUT_S);

    // Timeout fallback — treat-as-rejected
    const timer = setTimeout(async () => {
      if (resolved) return;
      resolved = true;
      unsubscribe();

      log.warn({ runId, approvalId }, "approval wait timed out; rejecting execution");
      try {
        // CONTRACT: use RunSequenceRegistry to avoid PK collision with concurrent writes.
        const seqNow = await RunSequenceRegistry.getAndIncrement(runId);
        await recordEvent(runId, seqNow, "tool_call_rejected", {
          approvalId,
          reason: "timeout",
        });

        publish(userId, {
          kind: "tool_approval_resolved",
          runId,
          approvalId,
          approved: false,
        });
      } catch (err) {
        log.error({ runId, err }, "failed to write tool_call_rejected event on timeout");
      }
      resolve(false);
    }, timeoutMs);

    // Event Bus Subscription
    const unsubscribe = subscribe(userId, (event: RunnerEvent) => {
      if (resolved) return;
      if (event.kind === "tool_approval_resolved" && event.runId === runId && event.approvalId === approvalId) {
        resolved = true;
        clearTimeout(timer);
        unsubscribe();
        log.info({ runId, approvalId, approved: event.approved }, "approval event received");
        resolve(event.approved);
      }
    });
  });
}

/** Outcome of {@link runToolApprovalGate}. `proceed:false` carries the
 *  exact LLM-facing envelope to return in place of executing. */
export type ApprovalGateResult =
  | { proceed: true }
  | { proceed: false; result: { isError: true; message: string } };

/**
 * Interactive HITL approval gate invoked by `ToolApprovalMiddleware`.
 *
 * Returns `{ proceed: true }` when no approval is needed OR the user
 * approved; `{ proceed: false, result }` when rejected / timed out /
 * registration failed.
 *
 * CONTRACT: caller skips system/exempt tools before calling this
 * (see `APPROVAL_EXEMPT_TOOLS`).
 */
export async function runToolApprovalGate(params: {
  toolName: string;
  args: unknown;
  /** AI SDK toolCallId (execute's args[1].toolCallId) — preferred over
   *  event lookup to avoid retry race conditions. */
  toolCallId?: string;
  mcp?: McpToolCallMeta;
  sshPolicy?: ResolvedSshHostPolicy;
  approvalMode: "always" | "auto" | "never";
  runId: string;
  userId: string;
}): Promise<ApprovalGateResult> {
  const { toolName, args: toolArgs, approvalMode, runId, userId, mcp, sshPolicy } = params;

  const { needsApproval } = await evaluateApprovalDecision(
    toolName,
    toolArgs,
    approvalMode,
    mcp,
    sshPolicy,
  );
  if (!needsApproval) return { proceed: true };

  const approvalId = crypto.randomUUID();
  const toolCallId = params.toolCallId || (await resolveToolCallId(runId, toolName));

  try {
    const seqNow = await RunSequenceRegistry.getAndIncrement(runId);
    log.info({ runId, toolName, approvalId, toolCallId, seq: seqNow }, "triggering manual tool approval gate");
    await recordEvent(runId, seqNow, "approval_requested", {
      approvalId,
      toolName,
      arguments: toolArgs,
      toolCallId,
      message: `Approval required: Agent is requesting permission to execute tool '${toolName}'.`,
    });
    publish(userId, {
      kind: "tool_approval_requested",
      runId,
      approvalId,
      toolName,
      args: toolArgs,
      toolCallId,
      message: `Approval required for tool '${toolName}'`,
    });
  } catch (e) {
    log.error({ runId, toolName, err: e }, "failed to write approval_requested event or publish approval request");
    return { proceed: false, result: { isError: true, message: `Tool approval registration failed: ${String(e)}` } };
  }

  const approved = await waitForApproval(runId, approvalId, userId);
  if (!approved) {
    await recordInterceptionLog({
      runId,
      userId,
      stage: "tool_call",
      category: "tool_approval",
      policyName: "HITL Approval Gate",
      policyType: "builtin_rule",
      toolName,
      action: "block",
      severity: "high",
      payload: {
        approvalId,
        reason: "Tool execution was rejected or timed out by the user",
      },
    });
    return { proceed: false, result: { isError: true, message: `Tool execution was rejected or timed out by the user.` } };
  }
  return { proceed: true };
}
