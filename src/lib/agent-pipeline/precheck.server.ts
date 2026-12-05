/**
 * Layer 1 Hard Pre-Check — runs inside Risk Guard BEFORE HITL approval so
 * commands/code violating hard security invariants are rejected immediately
 * without prompting the user for pointless manual approval.
 *
 * Covers:
 *  - `run_ssh_command`: SSH server `commandDeny` / `commandAllow` policy + returns
 *    host `hasAllowlist` & `commandApprove` metadata for downstream risk evaluation.
 *  - `run_local_command`: `checkSensitiveCommand` and `validateLocalShellCwd`.
 *  - `run_code_in_sandbox`: static AST/regex scan (`scanCodeStatic`).
 */

import "server-only";

import { eq } from "drizzle-orm";

import { db } from "@/lib/db";
import { SshServerTable } from "@/lib/db/schema";
import { evaluateCommandPolicy } from "@/lib/ssh/policy";
import {
  checkSensitiveCommand,
  validateLocalShellCwd,
} from "@/lib/local-shell/command-guard.server";
import { isLocalShellEnabled } from "@/lib/local-shell/executor.server";
import { scanCodeStatic } from "@/lib/sandbox/static-scan";

import { recordInterceptionLog } from "./guardrail-service";
import type { MiddlewareContext, ToolCall } from "./types";

export interface ResolvedSshHostPolicy {
  hasAllowlist: boolean;
  commandApprove: readonly string[] | null;
}

export type ToolPrecheckOutcome =
  | { blocked: false; sshPolicy?: ResolvedSshHostPolicy }
  | { blocked: true; result: Record<string, unknown> };

async function lookupSshPolicyRow(
  serverName: string,
  agentSshServerIds?: readonly string[],
): Promise<{
  id: string;
  commandAllow: string[] | null;
  commandDeny: string[];
  commandApprove: string[] | null;
} | null> {
  try {
    const rows = await db
      .select({
        id: SshServerTable.id,
        commandAllow: SshServerTable.commandAllow,
        commandDeny: SshServerTable.commandDeny,
        commandApprove: SshServerTable.commandApprove,
      })
      .from(SshServerTable)
      .where(eq(SshServerTable.name, serverName))
      .limit(1);
    const row = rows[0] ?? null;
    if (!row) return null;
    // SECURITY: never leak policy details of unbound servers; let the tool
    // execution path return the standard NOT_FOUND envelope.
    if (agentSshServerIds && !agentSshServerIds.includes(row.id)) {
      return null;
    }
    return {
      id: row.id,
      commandAllow: Array.isArray(row.commandAllow) ? row.commandAllow : null,
      commandDeny: Array.isArray(row.commandDeny) ? row.commandDeny : [],
      commandApprove: Array.isArray(row.commandApprove) ? row.commandApprove : null,
    };
  } catch {
    return null;
  }
}

export async function runToolPrecheck(
  ctx: MiddlewareContext,
  call: ToolCall,
): Promise<ToolPrecheckOutcome> {
  if (call.mcp) return { blocked: false };
  const args = call.args && typeof call.args === "object"
    ? (call.args as Record<string, unknown>)
    : null;
  if (!args) return { blocked: false };

  // 1. SSH host allow/deny policy pre-check
  if (call.toolName === "run_ssh_command") {
    const serverName = typeof args.serverName === "string" ? args.serverName : "";
    const command = typeof args.command === "string" ? args.command : "";
    if (!serverName || !command) return { blocked: false };

    const boundIds = Array.isArray(ctx.metadata.agentSshServerIds)
      ? (ctx.metadata.agentSshServerIds as string[])
      : undefined;
    const server = await lookupSshPolicyRow(serverName, boundIds);
    if (!server) return { blocked: false };

    const decision = evaluateCommandPolicy(
      command,
      server.commandAllow,
      server.commandDeny,
    );
    if (!decision.allowed) {
      await recordInterceptionLog({
        runId: ctx.runId,
        userId: ctx.userId,
        stage: "tool_call",
        category: "tool_risk",
        policyName: "SSH Command Policy (Allow/Deny)",
        policyType: "builtin_rule",
        toolName: call.toolName,
        action: "block",
        severity: "high",
        payload: {
          serverName,
          reason: decision.reason,
          ...(decision.matchedPattern ? { matchedPattern: decision.matchedPattern } : {}),
        },
      });
      return {
        blocked: true,
        result: {
          ok: false,
          error: "POLICY_DENIED",
          message: decision.reason ?? "Command rejected by ssh_server policy.",
          ...(decision.matchedPattern ? { matchedPattern: decision.matchedPattern } : {}),
        },
      };
    }

    return {
      blocked: false,
      sshPolicy: {
        hasAllowlist: server.commandAllow !== null,
        commandApprove: server.commandApprove,
      },
    };
  }

  // 2. Local shell sensitive command & cwd guard pre-check
  if (call.toolName === "run_local_command") {
    if (!isLocalShellEnabled()) return { blocked: false };
    const command = typeof args.command === "string" ? args.command : "";
    if (command) {
      const guard = checkSensitiveCommand(command);
      if (!guard.allowed) {
        await recordInterceptionLog({
          runId: ctx.runId,
          userId: ctx.userId,
          stage: "tool_call",
          category: "tool_risk",
          policyName: `Local Shell Guard (${guard.rule})`,
          policyType: "builtin_rule",
          toolName: call.toolName,
          action: "block",
          severity: "critical",
          payload: { rule: guard.rule, reason: guard.reason },
        });
        return {
          blocked: true,
          result: {
            ok: false,
            error: "SENSITIVE_ACCESS_DENIED",
            rule: guard.rule,
            message: `${guard.reason} Do not attempt to read \`.env\` files, host credential stores, or sensitive environment variables.`,
          },
        };
      }
    }

    const cwd = typeof args.cwd === "string" ? args.cwd : undefined;
    const cwdCheck = await validateLocalShellCwd(cwd);
    if (!cwdCheck.ok) {
      if (cwdCheck.error === "SENSITIVE_ACCESS_DENIED") {
        await recordInterceptionLog({
          runId: ctx.runId,
          userId: ctx.userId,
          stage: "tool_call",
          category: "tool_risk",
          policyName: `Local Shell CWD Guard (${cwdCheck.rule ?? "CWD"})`,
          policyType: "builtin_rule",
          toolName: call.toolName,
          action: "block",
          severity: "critical",
          payload: { cwd, reason: cwdCheck.message },
        });
      }
      return { blocked: true, result: { ...cwdCheck } };
    }
    return { blocked: false };
  }

  // 3. Sandbox static code scan pre-check
  if (call.toolName === "run_code_in_sandbox") {
    const codeText = typeof args.code_text === "string" ? args.code_text : "";
    const language = args.language === "python" || args.language === "javascript"
      ? args.language
      : null;
    if (codeText && language) {
      const scan = await scanCodeStatic(codeText, language);
      if (!scan.passed) {
        const detail = scan.violations.map((v) => `[${v.ruleId}] ${v.message}`).join("; ");
        await recordInterceptionLog({
          runId: ctx.runId,
          userId: ctx.userId,
          stage: "tool_call",
          category: "tool_risk",
          policyName: "Sandbox Static Code Scan",
          policyType: "builtin_rule",
          toolName: call.toolName,
          action: "block",
          severity: "high",
          payload: { language, violations: scan.violations },
        });
        return {
          blocked: true,
          result: {
            ok: false,
            error: "STATIC_SCAN_BLOCKED",
            message: `Code blocked by static security scan: ${detail}`,
          },
        };
      }
    }
    return { blocked: false };
  }

  return { blocked: false };
}
