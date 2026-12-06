/**
 * Layer 1 Hard Pre-Check — runs inside Risk Guard BEFORE HITL approval so
 * commands/code/queries/paths violating hard security invariants are rejected
 * immediately without prompting the user for pointless manual approval.
 *
 * Covers:
 *  - `run_ssh_command`: SSH server `commandDeny` / `commandAllow` policy + returns
 *    host `hasAllowlist` metadata for downstream risk evaluation.
 *  - `run_local_command`: `isLocalShellEnabled`, `checkSensitiveCommand`, and
 *    `validateLocalShellCwd`.
 *  - `run_code_in_sandbox`: static AST/regex scan (`scanCodeStatic`).
 *  - `extract_dataset_by_sql`: DataSource SQL AST policy (`validateSqlAgainstPolicy`)
 *    + returns `isWrite` metadata for downstream risk evaluation.
 *  - `write_file` / `edit_file` / `move_file` / `delete_file`: Host Files path
 *    jail policy (`READ_ONLY_MOUNT` / `PATH_ESCAPE` / `INVALID_PATH`).
 *  - `download_file`: HTTPS scheme, path jail, dot-segment, and extension allowlist.
 */

import "server-only";

import { eq } from "drizzle-orm";

import { db } from "@/lib/db";
import { DataSourceTable, SshServerTable } from "@/lib/db/schema";
import { validateSqlAgainstPolicy } from "@/lib/data-sources/policy";
import { isSupportedDataSource, type DataSourceId } from "@/lib/data-sources/types";
import { precheckDownloadPolicy } from "@/lib/host-files/download-runtime-tools";
import { resolveAcrossRoots } from "@/lib/host-files/jail.server";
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
}

export interface ResolvedSqlPolicy {
  isWrite: boolean;
}

export type ToolPrecheckOutcome =
  | {
      blocked: false;
      sshPolicy?: ResolvedSshHostPolicy;
      sqlPolicy?: ResolvedSqlPolicy;
    }
  | { blocked: true; result: Record<string, unknown> };

const HOST_FILE_WRITE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "move_file",
  "delete_file",
]);

const HOST_FILE_POLICY_ERRORS = new Set([
  "READ_ONLY_MOUNT",
  "PATH_ESCAPE",
  "INVALID_PATH",
]);

async function lookupDataSourcePolicyRow(
  dataSourceName: string,
  agentDataSourceIds?: readonly string[],
): Promise<{
  id: string;
  provider: DataSourceId;
  readOnly: boolean;
  tableAllowlist: string[] | null;
  tableDenylist: string[];
} | null> {
  try {
    const rows = await db
      .select({
        id: DataSourceTable.id,
        enabled: DataSourceTable.enabled,
        provider: DataSourceTable.provider,
        readOnly: DataSourceTable.readOnly,
        tableAllowlist: DataSourceTable.tableAllowlist,
        tableDenylist: DataSourceTable.tableDenylist,
      })
      .from(DataSourceTable)
      .where(eq(DataSourceTable.name, dataSourceName))
      .limit(1);
    const row = rows[0] ?? null;
    if (!row || !row.enabled || !isSupportedDataSource(row.provider)) return null;
    // SECURITY: never leak policy details of unbound data sources; let the tool
    // execution path return the standard NOT_FOUND envelope.
    if (agentDataSourceIds && !agentDataSourceIds.includes(row.id)) {
      return null;
    }
    return {
      id: row.id,
      provider: row.provider,
      readOnly: row.readOnly,
      tableAllowlist: Array.isArray(row.tableAllowlist) ? row.tableAllowlist : null,
      tableDenylist: Array.isArray(row.tableDenylist) ? row.tableDenylist : [],
    };
  } catch {
    return null;
  }
}

async function lookupSshPolicyRow(
  serverName: string,
  agentSshServerIds?: readonly string[],
): Promise<{
  id: string;
  commandAllow: string[] | null;
  commandDeny: string[];
} | null> {
  try {
    const rows = await db
      .select({
        id: SshServerTable.id,
        commandAllow: SshServerTable.commandAllow,
        commandDeny: SshServerTable.commandDeny,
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
      },
    };
  }

  // 2. Local shell enabled, sensitive command & cwd guard pre-check
  if (call.toolName === "run_local_command") {
    if (!isLocalShellEnabled()) {
      const message =
        process.env.NANGO_DESKTOP === "1"
          ? "Local shell execution is disabled (`host.shell.enabled` is false). " +
            "An administrator can enable it in Admin → Config."
          : "Local shell execution is only available in Nango Desktop.";
      await recordInterceptionLog({
        runId: ctx.runId,
        userId: ctx.userId,
        stage: "tool_call",
        category: "tool_risk",
        policyName: "Local Shell Guard (DISABLED)",
        policyType: "builtin_rule",
        toolName: call.toolName,
        action: "block",
        severity: "medium",
        payload: { reason: message },
      });
      return {
        blocked: true,
        result: {
          ok: false,
          error: "LOCAL_SHELL_DISABLED",
          message,
        },
      };
    }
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

  // 4. Data source SQL AST policy pre-check
  if (call.toolName === "extract_dataset_by_sql") {
    const dataSourceName =
      typeof args.data_source_name === "string" ? args.data_source_name : "";
    const sqlText = typeof args.sql_text === "string" ? args.sql_text : "";
    if (!dataSourceName || !sqlText) return { blocked: false };

    const boundIds = Array.isArray(ctx.metadata.agentDataSourceIds)
      ? (ctx.metadata.agentDataSourceIds as string[])
      : undefined;
    const ds = await lookupDataSourcePolicyRow(dataSourceName, boundIds);
    if (!ds) return { blocked: false };

    const cleanedSql = sqlText.trim().replace(/;\s*$/, "");
    if (!cleanedSql) return { blocked: false };

    const decision = validateSqlAgainstPolicy(
      cleanedSql,
      ds.provider,
      {
        readOnly: ds.readOnly,
        tableAllowlist: ds.tableAllowlist,
        tableDenylist: ds.tableDenylist,
      },
      { singleStatement: true },
    );
    if (!decision.ok) {
      await recordInterceptionLog({
        runId: ctx.runId,
        userId: ctx.userId,
        stage: "tool_call",
        category: "tool_risk",
        policyName: `Data Source SQL Policy (${decision.code})`,
        policyType: "builtin_rule",
        toolName: call.toolName,
        action: "block",
        severity: decision.code === "PARSE_ERROR" ? "medium" : "high",
        payload: {
          dataSourceName,
          code: decision.code,
          reason: decision.message,
        },
      });
      return {
        blocked: true,
        result: {
          ok: false,
          error: { code: decision.code, message: decision.message },
        },
      };
    }

    return {
      blocked: false,
      sqlPolicy: { isWrite: decision.isWrite },
    };
  }

  // 5. Host file write/delete/move path-jail & read-only mount pre-check
  if (HOST_FILE_WRITE_TOOLS.has(call.toolName)) {
    const candidatePaths: string[] = [];
    if (call.toolName === "move_file") {
      if (typeof args.source_path === "string" && args.source_path) {
        candidatePaths.push(args.source_path);
      }
      if (typeof args.destination_path === "string" && args.destination_path) {
        candidatePaths.push(args.destination_path);
      }
    } else if (typeof args.path === "string" && args.path) {
      candidatePaths.push(args.path);
    }

    for (const targetPath of candidatePaths) {
      const resolved = await resolveAcrossRoots(targetPath, "write");
      if (!resolved.ok && HOST_FILE_POLICY_ERRORS.has(resolved.error)) {
        await recordInterceptionLog({
          runId: ctx.runId,
          userId: ctx.userId,
          stage: "tool_call",
          category: "tool_risk",
          policyName: `Host Files Jail (${resolved.error})`,
          policyType: "builtin_rule",
          toolName: call.toolName,
          action: "block",
          severity: "high",
          payload: { path: targetPath, error: resolved.error, reason: resolved.message },
        });
        return {
          blocked: true,
          result: { ok: false, error: resolved.error, message: resolved.message },
        };
      }
    }
    return { blocked: false };
  }

  // 6. Download file static policy pre-check (HTTPS, jail, dot-segment, extension)
  if (call.toolName === "download_file") {
    const url = typeof args.url === "string" ? args.url : "";
    const targetPath = typeof args.target_path === "string" ? args.target_path : "";
    if (url && targetPath) {
      const err = await precheckDownloadPolicy(url, targetPath);
      if (err && !err.ok) {
        await recordInterceptionLog({
          runId: ctx.runId,
          userId: ctx.userId,
          stage: "tool_call",
          category: "tool_risk",
          policyName: `Download File Policy (${err.error})`,
          policyType: "builtin_rule",
          toolName: call.toolName,
          action: "block",
          severity: "high",
          payload: {
            url: url.slice(0, 200),
            targetPath,
            error: err.error,
            reason: err.message,
          },
        });
        return { blocked: true, result: { ...err } };
      }
    }
    return { blocked: false };
  }

  return { blocked: false };
}
