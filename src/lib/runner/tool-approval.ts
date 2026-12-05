import "server-only";

import crypto from "crypto";
import { eq } from "drizzle-orm";

import { db } from "@/lib/db";
import { SshServerTable } from "@/lib/db/schema";
import type { ToolDefinition } from "@/lib/copilot/index.server";
import type { GracefulMcpProvider } from "@/lib/mcp/client-providers";
import { recordEvent, readEvents } from "@/lib/runner/event-store";
import { subscribe, publish, type RunnerEvent } from "@/lib/runner/event-bus";
import { RunSequenceRegistry } from "./sequence-registry";
import { getConfigMs } from "@/lib/config";
import { recordInterceptionLog } from "@/lib/agent-pipeline/guardrail-service";
import type { ResolvedSshHostPolicy } from "@/lib/agent-pipeline/precheck.server";
import { buildMcpRiskMeta, evaluateToolRisk } from "@/lib/agent-pipeline/risk-registry";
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

/**
 * Determine if approval is needed based on mode, toolName, arguments, and ToolRiskRegistry.
 */
async function evaluateApprovalNeeded(
  toolName: string,
  args: unknown,
  approvalMode: "always" | "auto" | "never",
  mcp?: McpToolCallMeta,
  sshPolicy?: ResolvedSshHostPolicy,
): Promise<boolean> {
  const evalResult = evaluateToolRisk(
    toolName,
    args,
    buildMcpRiskMeta(mcp),
    "lenient",
    sshPolicy ? { sshHasAllowlist: sshPolicy.hasAllowlist } : undefined,
  );

  // SECURITY: dynamically escalated destructive commands (e.g. `rm -rf`, `Format-Volume`)
  // cannot be bypassed even when an agent runs in `never` approval mode.
  if (approvalMode === "never") {
    return evalResult.dynamicallyEscalated && evalResult.riskLevel === "critical";
  }
  if (approvalMode === "always") return true;

  // Auto mode evaluation via Tool Risk Registry
  if (evalResult.requiresApproval) {
    log.info({ toolName, reason: evalResult.reason, riskLevel: evalResult.riskLevel }, "auto approval triggered: tool risk registry evaluation");
    return true;
  }

  // Per-SSH-server commandApprove list matching
  if (toolName === "run_ssh_command" && args && typeof args === "object") {
    const sshArgs = args as SshArgs;
    const command = sshArgs.command;
    const serverName = sshArgs.serverName;
    if (typeof command === "string" && typeof serverName === "string") {
      if (sshPolicy) {
        if (sshPolicy.commandApprove && sshPolicy.commandApprove.length > 0) {
          return matchSshApprovePatterns(command, serverName, sshPolicy.commandApprove);
        }
        return false;
      }
      try {
        const servers = await db
          .select()
          .from(SshServerTable)
          .where(eq(SshServerTable.name, serverName))
          .limit(1);
        const server = servers[0] ?? null;
        if (server && server.commandApprove && Array.isArray(server.commandApprove)) {
          return matchSshApprovePatterns(command, serverName, server.commandApprove);
        }
      } catch (e) {
        log.error({ serverName, err: e }, "failed to read SshServerTable for commandApprove checks; failing closed to require approval");
        return true;
      }
    }
  }

  return false;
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
 * The approval decision, factored out of {@link wrapToolApproval} so both
 * the legacy wrapper (MCP path) and the agent-pipeline ToolApprovalMiddleware
 * share ONE implementation (identical events / envelopes).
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

  const needsApproval = await evaluateApprovalNeeded(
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

/**
 * Wrap a tool definition with approval interception logic. Thin wrapper
 * over {@link runToolApprovalGate} — retained for the MCP provider path.
 *
 * CONTRACT: does nothing when `approvalMode === "never"`.
 * CONTRACT: caller is responsible for skipping system/exempt tools before
 * calling this — see `APPROVAL_EXEMPT_TOOLS` in `dispatch/builtin.ts`.
 */
export function wrapToolApproval(
  tool: ToolDefinition,
  toolName: string,
  approvalMode: "always" | "auto" | "never",
  runId: string,
  userId: string
): ToolDefinition {
  if (approvalMode === "never") return tool;
  const originalExecute = tool.execute;
  if (!originalExecute) return tool;

  const originalExecuteTyped = originalExecute as (...args: unknown[]) => unknown;

  return {
    ...tool,
    execute: async (...args: unknown[]) => {
      const gate = await runToolApprovalGate({
        toolName,
        args: args[0],
        toolCallId: (args[1] as { toolCallId?: string } | undefined)?.toolCallId,
        approvalMode,
        runId,
        userId,
      });
      if (!gate.proceed) return gate.result;
      return originalExecuteTyped.apply(tool, args);
    },
  };
}

/**
 * Wrap a GracefulMcpProvider so every tool it exposes is subject to the
 * same approval gate as server-side tools.
 *
 * CONTRACT: only call when `approvalMode !== "never"` — the caller
 * (`dispatch/builtin.ts`) guards this.
 */
export function createApprovalWrappedMcpProvider(
  provider: GracefulMcpProvider,
  approvalMode: "always" | "auto",
  runId: string,
  userId: string,
): GracefulMcpProvider {
  return {
    ...provider,
    async tools() {
      const rawTools = (await provider.tools()) as Record<string, unknown>;
      const result: Record<string, unknown> = {};
      for (const [name, tool] of Object.entries(rawTools)) {
        result[name] = wrapToolApproval(
          tool as ToolDefinition,
          name,
          approvalMode,
          runId,
          userId,
        );
      }
      return result as never;
    },
  };
}
