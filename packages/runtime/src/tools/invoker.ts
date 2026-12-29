// Single runtime tool-invocation pipeline for agent loop, HITL resume, Inspector, and automation.
import type { BlobStore } from "@nango/kernel";
import type {
  ApprovalMode,
  ApprovalModeSource,
  BlobRef,
  SecurityCheck,
  SecurityDecision,
  ToolRiskLevel,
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
      output: unknown;
      isError: boolean;
      durationMs: number;
      blobRef?: BlobRef;
    }
  | { kind: "denied"; reason: string; durationMs: number }
  | { kind: "needs_approval"; reason: string };

export interface ToolInvokerOptions {
  security: SecurityCheck;
  blobs?: BlobStore;
  resolveCallToolMeta?: (
    toolName: string,
  ) => { isWrite?: boolean; riskLevel?: ToolRiskLevel } | undefined;
  sanitizeOutput?: (toolName: string, output: unknown, opts: { origin: InvokeOrigin }) => unknown;
  maxOutputChars?: number;
  defaultTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;

function isOutputError(output: unknown): boolean {
  if (!output || typeof output !== "object") return false;
  const o = output as Record<string, unknown>;
  return o.isError === true || o.status === "error" || o.status === "denied";
}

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
        return { kind: "denied", reason: pre.decision.reason, durationMs: Date.now() - startMs };
      }
      if (pre.decision.action === "require_approval") {
        if (ctx.suspendPolicy === "deny") {
          return {
            kind: "denied",
            reason: `Approval required but caller cannot suspend: ${pre.decision.reason}`,
            durationMs: Date.now() - startMs,
          };
        }
        return { kind: "needs_approval", reason: pre.decision.reason };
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

    let rawOutput: unknown;
    let isError = false;
    try {
      rawOutput = await executeFn(call.args, combinedSignal);
    } catch (err) {
      isError = true;
      const msg = err instanceof Error ? err.message : String(err);
      rawOutput = { isError: true, status: "error", message: msg };
    }

    // SECURITY: Sanitize both success results AND error payloads consistently across all origins.
    const sanitized = this.opts.sanitizeOutput
      ? this.opts.sanitizeOutput(pre.effectiveName, rawOutput, { origin: ctx.origin })
      : rawOutput;

    if (isOutputError(sanitized)) {
      isError = true;
    }

    const shouldBound =
      hooks?.boundLargeOutput ??
      (ctx.origin !== "inspector" && pre.effectiveName !== "read_tool_output");
    let finalOutput = sanitized;
    let blobRef: BlobRef | undefined;
    if (shouldBound && this.opts.blobs) {
      const bounded = boundToolOutput(
        sanitized,
        this.opts.blobs,
        this.opts.maxOutputChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS,
      );
      finalOutput = bounded.output;
      blobRef = bounded.blobRef;
    }

    return {
      kind: "result",
      output: finalOutput,
      isError,
      durationMs: Date.now() - startMs,
      ...(blobRef ? { blobRef } : {}),
    };
  }
}
