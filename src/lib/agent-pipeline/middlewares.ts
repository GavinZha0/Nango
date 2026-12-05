/**
 * Agent pipeline — ordered tool middleware chain.
 *
 *   order 40  ToolApprovalMiddleware      (Risk Guard pre-check + G20 Headless Deny + HITL gate)
 *   order 50  ToolErrorHandlingMiddleware (converts thrown errors into `{ isError: true, ... }`)
 *   order 55  ToolResultSanitizationMiddleware (strips framework tags from external outputs)
 *
 * Lower order = outer, so Risk Guard & HITL approval run before error-handling
 * wraps the tool execution.
 */

import "server-only";

import type { childLogger } from "@/lib/observability/logger";
import { toToolFailure } from "@/lib/runner/tool-failure";
import {
  evaluateApprovalDecision,
  runToolApprovalGate,
} from "@/lib/runner/tool-approval";
import { getConfigBoolean } from "@/lib/config";

import { defineToolMiddleware } from "./compose";
import { runToolPrecheck } from "./precheck.server";
import { toolResultSanitizationMiddleware } from "./sanitizer";
import { recordInterceptionLog } from "./guardrail-service";
import type { ToolMiddleware } from "./types";

export { toolResultSanitizationMiddleware } from "./sanitizer";

/** order 50 — innermost: turn any throw into the structured isError envelope. */
export function toolErrorHandlingMiddleware(
  log?: ReturnType<typeof childLogger>,
  logEvent = "server_tool_failed",
): ToolMiddleware {
  return defineToolMiddleware({
    name: "tool-error-handling",
    order: 50,
    wrapToolCall: async (_ctx, call, next) => {
      try {
        return await next(call);
      } catch (err) {
        return toToolFailure(err, call.toolName, log, logEvent);
      }
    },
  });
}

/**
 * order 40 — Risk Guard (hard pre-check + risk evaluation + G20 Headless Deny)
 * followed by HITL approval gate.
 */
export function toolApprovalMiddleware(opts: {
  approvalMode: "always" | "auto" | "never";
  exemptTools: ReadonlySet<string>;
}): ToolMiddleware {
  return defineToolMiddleware({
    name: "tool-approval",
    order: 40,
    beforeToolCall: async (ctx, call) => {
      // SECURITY: MCP tools are never exempt from approval, even if a raw
      // tool name happens to collide with a built-in exempt tool.
      if (!call.mcp && opts.exemptTools.has(call.toolName)) return { action: "pass" };

      // Layer 1: Hard policy / static pre-check BEFORE headless or HITL gates
      // so forbidden commands or code fail fast without prompting the user.
      const precheck = await runToolPrecheck(ctx, call);
      if (precheck.blocked) {
        return { action: "block", result: precheck.result };
      }

      // G20 Headless Deny — immediately reject tools requiring manual approval in no-user runs
      // using the same approval decision as interactive HITL (so headless runs never hang for
      // timeout, never bypass SSH commandApprove, and honor explicit `never` mode on non-critical tools).
      if (ctx.isHeadless) {
        const decision = await evaluateApprovalDecision(
          call.toolName,
          call.args,
          opts.approvalMode,
          call.mcp,
          precheck.sshPolicy,
        );
        const headlessBlocked =
          decision.needsApproval ||
          (!decision.risk.headlessAllowed && opts.approvalMode !== "never");
        if (headlessBlocked) {
          if (ctx.runId) {
            await recordInterceptionLog({
              runId: ctx.runId,
              userId: ctx.userId,
              stage: "tool_call",
              category: "tool_risk",
              policyName: "G20 - Headless Deny",
              policyType: "builtin_rule",
              toolName: call.toolName,
              action: "block",
              severity:
                decision.risk.riskLevel === "critical" || decision.risk.riskLevel === "high"
                  ? decision.risk.riskLevel
                  : "medium",
              payload: {
                reason:
                  decision.reason ??
                  "Tool requires manual approval but was executed headlessly",
                riskLevel: decision.risk.riskLevel,
                ...(call.mcp
                  ? { mcpServerId: call.mcp.mcpServerId, rawToolName: call.mcp.rawToolName }
                  : {}),
              },
            });
          }

          return {
            action: "block",
            result: {
              isError: true,
              toolName: call.toolName,
              code: "POLICY_DENIED",
              message: "Headless execution denied by policy",
            },
          };
        }

        // Headless run is allowed to proceed — never fall through to interactive HITL wait.
        return { action: "pass" };
      }

      if (!ctx.runId) return { action: "pass" };
      const gate = await runToolApprovalGate({
        toolName: call.toolName,
        args: call.args,
        toolCallId: call.toolCallId,
        mcp: call.mcp,
        sshPolicy: precheck.sshPolicy,
        approvalMode: opts.approvalMode,
        runId: ctx.runId,
        userId: ctx.userId,
      });
      return gate.proceed ? { action: "pass" } : { action: "block", result: gate.result };
    },
  });
}

/**
 * The server-tool middleware chain applied in built-in dispatch.
 */
export function buildServerToolMiddlewares(opts: {
  approvalMode: "always" | "auto" | "never";
  exemptTools: ReadonlySet<string>;
  log?: ReturnType<typeof childLogger>;
}): ToolMiddleware[] {
  const middlewares: ToolMiddleware[] = [];

  // Order 40: Risk Guard pre-check + G20 Headless Deny + HITL approval gate
  middlewares.push(
    toolApprovalMiddleware({ approvalMode: opts.approvalMode, exemptTools: opts.exemptTools }),
  );

  // Order 50: Error handling (always present)
  middlewares.push(toolErrorHandlingMiddleware(opts.log, "server_tool_failed"));

  // Order 55: Result sanitization (if enabled)
  const sanitizationEnabled = getConfigBoolean("guardrail.result_sanitization.enabled", true);
  if (sanitizationEnabled) {
    middlewares.push(toolResultSanitizationMiddleware());
  }

  return middlewares;
}
