export type ErrorCode =
  | "INVALID_STATE"
  | "NOT_FOUND"
  | "CONFLICT"
  | "POLICY_DENIED"
  | "RATE_LIMITED"
  | "APPROVAL_REQUIRED"
  | "CONCURRENCY_LIMIT"
  | "UPSTREAM_ERROR"
  | "ABORTED"
  | "INTERNAL";

export interface NangoErrorOptions {
  hint?: string;
  retryable?: boolean;
  details?: unknown;
}

export class NangoError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;
  readonly hint?: string;
  readonly retryable?: boolean;

  constructor(code: ErrorCode, message: string, detailsOrOpts?: unknown) {
    super(message);
    this.name = "NangoError";
    this.code = code;
    if (
      detailsOrOpts &&
      typeof detailsOrOpts === "object" &&
      ("hint" in detailsOrOpts || "retryable" in detailsOrOpts || "details" in detailsOrOpts)
    ) {
      const opts = detailsOrOpts as NangoErrorOptions;
      this.hint = opts.hint;
      this.retryable = opts.retryable;
      this.details = opts.details;
    } else {
      this.details = detailsOrOpts;
    }
  }
}

export function isNangoError(err: unknown): err is NangoError {
  return err instanceof NangoError;
}
