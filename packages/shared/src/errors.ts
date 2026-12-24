export type ErrorCode =
  | "INVALID_STATE"
  | "NOT_FOUND"
  | "POLICY_DENIED"
  | "APPROVAL_REQUIRED"
  | "CONCURRENCY_LIMIT"
  | "UPSTREAM_ERROR"
  | "ABORTED"
  | "INTERNAL";

export class NangoError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "NangoError";
    this.code = code;
    this.details = details;
  }
}

export function isNangoError(err: unknown): err is NangoError {
  return err instanceof NangoError;
}
