// Single runtime tool-invocation pipeline for agent loop, HITL resume, Inspector, and automation.
import type { BlobStore } from "@nango/kernel";
import {
  isToolOutcome,
  toToolError,
  toolError,
  toolOk,
  type ApprovalMode,
  type ApprovalModeSource,
  type BlobRef,
  type SecurityCheck,
  type SecurityCheckpointId,
  type SecurityDecision,
  type ToolError,
  type ToolOutcome,
  type ToolRiskLevel,
} from "@nango/shared";
import { DEFAULT_TOOL_OUTPUT_MAX_CHARS, boundToolOutput } from "./results.js";

export type InvokeOrigin = "agent" | "automation" | "test" | "workflow" | "inspector";

export interface ToolCallSpec {
  toolCallId: string;
  name: string;
  args: unknown;
  isWrite?: boolean;
  riskLevel?: ToolRiskLevel;
}

export interface InvokeContext {
  origin: InvokeOrigin;
  userId: string;
  agentId: string;
  sessionId?: string;
  taskId?: string;
  runId?: string;
  manualRequestId?: string;
  workingDir: string | null;
  unattended: boolean;
  tainted?: boolean;
  approvalMode?: ApprovalMode;
  approvalModeSource?: ApprovalModeSource;
  // HITL resume receipt: proves the human approved this exact toolName; Layer 1 & deny rules are still rechecked.
  approvalReceipt?: { interactionId: string; toolName: string };
  suspendPolicy?: "interaction" | "deny";
  timeoutMs?: number;
  signal: AbortSignal;
}

export interface PreflightResult {
  decision: SecurityDecision;
  effectiveName: string;
  effectiveArgs: unknown;
  isWrite: boolean;
  riskLevel?: ToolRiskLevel;
}

export type InvokeOutcome =
  | {
      kind: "result";
      output: ToolOutcome;
      isError: boolean;
      durationMs: number;
      blobRef?: BlobRef;
    }
  | {
      kind: "denied";
      reason: string;
      durationMs: number;
      checkpoint?: SecurityCheckpointId;
      guardId?: string;
    }
  | {
      kind: "needs_approval";
      reason: string;
      checkpoint?: SecurityCheckpointId;
      guardId?: string;
    };

export interface ToolInvokerOptions {
  security: SecurityCheck;
  blobs?: BlobStore;
  resolveCallToolMeta?: (
    toolName: string,
  ) => { isWrite?: boolean; riskLevel?: ToolRiskLevel } | undefined;
  sanitizeOutput?: (
    toolName: string,
    output: unknown,
    opts: { origin: InvokeOrigin; runId?: string },
  ) => unknown;
  maxOutputChars?: number;
  defaultTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;

export class ToolInvoker {
  private readonly opts: ToolInvokerOptions;

  constructor(opts: ToolInvokerOptions) {
    this.opts = opts;
  }

  // Unwrap Smart Mode call_tool and evaluate current policy with server-owned context.
  preflight(call: ToolCallSpec, ctx: InvokeContext): PreflightResult {
    let effectiveName = call.name;
    let effectiveArgs: unknown = call.args;
    let metaOverride: { isWrite?: boolean; riskLevel?: ToolRiskLevel } | undefined;

    if (call.name === "call_tool" && call.args && typeof call.args === "object") {
      const wrapped = call.args as { toolName?: unknown; args?: unknown };
      if (typeof wrapped.toolName === "string" && wrapped.toolName.length > 0) {
        effectiveName = wrapped.toolName;
        effectiveArgs = wrapped.args ?? {};
        metaOverride = this.opts.resolveCallToolMeta?.(effectiveName);
      }
    }

    const isWrite = metaOverride?.isWrite ?? call.isWrite ?? false;
    const riskLevel = metaOverride?.riskLevel ?? call.riskLevel;

    const rawDecision = this.opts.security.evaluateToolCall({
      toolName: effectiveName,
      args: effectiveArgs,
      agentId: ctx.agentId,
      userId: ctx.userId,
      taskId: ctx.taskId,
      unattended: ctx.unattended,
      workingDir: ctx.workingDir,
      isWrite,
      riskLevel,
      tainted: ctx.tainted,
      approvalMode: ctx.approvalMode,
      approvalModeSource: ctx.approvalModeSource,
    });

    // SECURITY: Layer 1 hard denies ALWAYS win — never bypassed by inspector origin or prior approval receipt.
    if (rawDecision.action === "deny") {
      return { decision: rawDecision, effectiveName, effectiveArgs, isWrite, riskLevel };
    }

    if (rawDecision.action === "require_approval") {
      // Inspector: the authenticated operator explicitly initiated this single action.
      if (ctx.origin === "inspector") {
        return { decision: { action: "allow" }, effectiveName, effectiveArgs, isWrite, riskLevel };
      }
      // HITL resume: valid receipt matching the exact approved toolName satisfies the approval prompt.
      if (
        ctx.approvalReceipt &&
        (ctx.approvalReceipt.toolName === call.name ||
          ctx.approvalReceipt.toolName === effectiveName)
      ) {
        return { decision: { action: "allow" }, effectiveName, effectiveArgs, isWrite, riskLevel };
      }
    }

    return { decision: rawDecision, effectiveName, effectiveArgs, isWrite, riskLevel };
  }

  // Unified execution pipeline: preflight -> onBeforeExecute -> timeout/abort execute -> sanitize -> bound large output.
  async invoke(
    call: ToolCallSpec,
    ctx: InvokeContext,
    executeFn: (args: unknown, signal: AbortSignal) => Promise<unknown>,
    hooks?: {
      onBeforeExecute?: (pre: PreflightResult) => void | Promise<void>;
      skipPolicyCheck?: boolean;
      boundLargeOutput?: boolean;
    },
  ): Promise<InvokeOutcome> {
    const startMs = Date.now();
    const pre = this.preflight(call, ctx);

    if (!hooks?.skipPolicyCheck) {
      if (pre.decision.action === "deny") {
        return {
          kind: "denied",
          reason: pre.decision.reason,
          durationMs: Date.now() - startMs,
          checkpoint: pre.decision.checkpoint,
          guardId: pre.decision.guardId,
        };
      }
      if (pre.decision.action === "require_approval") {
        if (ctx.suspendPolicy === "deny") {
          return {
            kind: "denied",
            reason: `Approval required but caller cannot suspend: ${pre.decision.reason}`,
            durationMs: Date.now() - startMs,
            checkpoint: pre.decision.checkpoint,
            guardId: pre.decision.guardId,
          };
        }
        return {
          kind: "needs_approval",
          reason: pre.decision.reason,
          checkpoint: pre.decision.checkpoint,
          guardId: pre.decision.guardId,
        };
      }
    }

    // Keep onBeforeExecute synchronous when non-thenable so parallel SDK tool calls observe
    // immediate suspension (e.g. ask()) before sibling tools enter executeFn.
    const beforeRes = hooks?.onBeforeExecute?.(pre);
    if (beforeRes && typeof (beforeRes as Promise<void>).then === "function") {
      await beforeRes;
    }

    const timeoutMs = ctx.timeoutMs ?? this.opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    const combinedSignal =
      timeoutMs > 0 ? AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)]) : ctx.signal;

    let normalized: ToolOutcome;
    try {
      const raw = await executeFn(call.args, combinedSignal);
      if (isToolOutcome(raw)) {
        normalized = raw;
      } else if (
        raw &&
        typeof raw === "object" &&
        (raw as { isError?: unknown }).isError === true
      ) {
        const msg = (raw as { message?: unknown }).message;
        normalized = toolError(
          "TOOL_ERROR",
          typeof msg === "string" && msg.length > 0 ? msg : "Tool execution failed",
        );
      } else {
        normalized = toolOk(raw);
      }
    } catch (err) {
      normalized = { ok: false, error: toToolError(err) };
    }

    // SECURITY: Sanitize both success payloads AND error envelopes consistently across all origins.
    if (this.opts.sanitizeOutput) {
      if (normalized.ok) {
        normalized = toolOk(
          this.opts.sanitizeOutput(pre.effectiveName, normalized.data, {
            origin: ctx.origin,
            runId: ctx.runId,
          }),
          normalized.blobRef,
        );
      } else {
        const sanitizedErr = this.opts.sanitizeOutput(pre.effectiveName, normalized.error, {
          origin: ctx.origin,
          runId: ctx.runId,
        }) as ToolError;
        normalized = { ok: false, error: sanitizedErr };
      }
    }

    const shouldBound =
      hooks?.boundLargeOutput ??
      (ctx.origin !== "inspector" && pre.effectiveName !== "read_tool_output");
    let blobRef: BlobRef | undefined;
    if (normalized.ok && shouldBound && this.opts.blobs) {
      const bounded = boundToolOutput(
        normalized.data,
        this.opts.blobs,
        this.opts.maxOutputChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS,
      );
      if (bounded.blobRef) {
        blobRef = bounded.blobRef;
        normalized = toolOk(bounded.output, bounded.blobRef.path);
      }
    }

    return {
      kind: "result",
      output: normalized,
      isError: !normalized.ok,
      durationMs: Date.now() - startMs,
      ...(blobRef ? { blobRef } : {}),
    };
  }
}
