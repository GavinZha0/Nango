// Unified ToolOutcome / ToolError envelope and AI SDK v7 toModelOutput converter.
import { isNangoError, type ErrorCode } from "./errors.js";

export type ToolErrorCode =
  | "INVALID_ARGUMENT"
  | "NOT_FOUND"
  | "POLICY_DENIED"
  | "APPROVAL_DENIED"
  | "TIMEOUT"
  | "CANCELLED"
  | "INTERRUPTED"
  | "UNAVAILABLE"
  | "TOOL_ERROR"
  | "INTERNAL";

export interface ToolError {
  readonly code: ToolErrorCode;
  readonly message: string;
  readonly hint?: string;
  readonly retryable?: boolean;
  readonly details?: Record<string, unknown>;
}

export type ToolOutcome =
  | { readonly ok: true; readonly data: unknown; readonly blobRef?: string }
  | { readonly ok: false; readonly error: ToolError };

export interface ToolMediaContentWrapper {
  readonly nangoMediaContent: ReadonlyArray<
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "image-data"; readonly data: string; readonly mediaType: string }
  >;
}

// In-process-only failure metadata attached non-enumerably so it never leaks into LLM JSON.
export const TOOL_FAILURE_CAUSE: unique symbol = Symbol.for("nango.toolFailureCause");

export interface ToolFailureCause {
  name?: string;
  stack?: string;
  code?: string | number;
  httpStatus?: number;
}

export function toolOk(
  data: unknown,
  blobRef?: string,
): {
  readonly ok: true;
  readonly data: unknown;
  readonly blobRef?: string;
} {
  return blobRef ? { ok: true, data, blobRef } : { ok: true, data };
}

export function toolError(
  code: ToolErrorCode,
  message: string,
  opts?: { hint?: string; retryable?: boolean; details?: Record<string, unknown> },
): { readonly ok: false; readonly error: ToolError } {
  const err: ToolError = {
    code,
    message,
    ...(opts?.hint ? { hint: opts.hint } : {}),
    ...(opts?.retryable !== undefined ? { retryable: opts.retryable } : {}),
    ...(opts?.details ? { details: opts.details } : {}),
  };
  return { ok: false, error: err };
}

export function isToolOutcome(value: unknown): value is ToolOutcome {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.ok === true && "data" in v) return true;
  if (v.ok === false && v.error && typeof v.error === "object") {
    const e = v.error as Record<string, unknown>;
    return typeof e.code === "string" && typeof e.message === "string";
  }
  return false;
}

export function isToolErrorOutcome(
  value: unknown,
): value is { readonly ok: false; readonly error: ToolError } {
  return isToolOutcome(value) && value.ok === false;
}

function mapNangoErrorCode(code: ErrorCode): ToolErrorCode {
  switch (code) {
    case "INVALID_STATE":
      return "INVALID_ARGUMENT";
    case "NOT_FOUND":
      return "NOT_FOUND";
    case "POLICY_DENIED":
      return "POLICY_DENIED";
    case "APPROVAL_REQUIRED":
      return "APPROVAL_DENIED";
    case "ABORTED":
      return "CANCELLED";
    case "UPSTREAM_ERROR":
    case "CONCURRENCY_LIMIT":
      return "UNAVAILABLE";
    default:
      return "INTERNAL";
  }
}

export function toToolError(err: unknown): ToolError {
  let code: ToolErrorCode = "INTERNAL";
  let message = err instanceof Error ? err.message : String(err);
  let hint: string | undefined;
  let retryable: boolean | undefined;
  let details: Record<string, unknown> | undefined;

  if (isNangoError(err)) {
    code = mapNangoErrorCode(err.code);
    hint = err.hint;
    retryable = err.retryable;
    if (err.details && typeof err.details === "object" && !Array.isArray(err.details)) {
      details = err.details as Record<string, unknown>;
    }
  } else if (err instanceof Error) {
    if (err.name === "TimeoutError" || /timed out/i.test(err.message)) {
      code = "TIMEOUT";
      retryable = true;
      hint = "Split long-running work into smaller steps or run it as an async task.";
    } else if (err.name === "AbortError") {
      code = "CANCELLED";
    }
  }

  if (!message) message = "Tool execution failed.";

  const out: ToolError = {
    code,
    message,
    ...(hint ? { hint } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
    ...(details ? { details } : {}),
  };

  if (err instanceof Error) {
    const cause: ToolFailureCause = { name: err.name, stack: err.stack };
    const rawCode = (err as { code?: unknown }).code;
    if (typeof rawCode === "string" || typeof rawCode === "number") cause.code = rawCode;
    const rawStatus =
      (err as { status?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode;
    if (typeof rawStatus === "number") cause.httpStatus = rawStatus;
    Object.defineProperty(out, TOOL_FAILURE_CAUSE, {
      value: cause,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }

  return out;
}

function isMediaContentWrapper(val: unknown): val is ToolMediaContentWrapper {
  return (
    Boolean(val) &&
    typeof val === "object" &&
    Array.isArray((val as { nangoMediaContent?: unknown }).nangoMediaContent)
  );
}

// Converts a ToolOutcome (or raw value) into an AI SDK v7 LanguageModelV3ToolResultOutput.
export function toToolModelOutput(output: unknown):
  | { type: "json"; value: never }
  | { type: "error-json"; value: never }
  | {
      type: "content";
      value: Array<
        { type: "text"; text: string } | { type: "image-data"; data: string; mediaType: string }
      >;
    } {
  if (isToolErrorOutcome(output)) {
    const { code, message, hint } = output.error;
    return {
      type: "error-json",
      value: { code, message, ...(hint ? { hint } : {}) } as never,
    };
  }
  if (isToolOutcome(output) && output.ok) {
    if (isMediaContentWrapper(output.data)) {
      return {
        type: "content",
        value: output.data.nangoMediaContent.map((p) =>
          p.type === "text"
            ? { type: "text" as const, text: p.text }
            : { type: "image-data" as const, data: p.data, mediaType: p.mediaType },
        ),
      };
    }
    return { type: "json", value: (output.data ?? null) as never };
  }
  return { type: "json", value: (output ?? null) as never };
}
