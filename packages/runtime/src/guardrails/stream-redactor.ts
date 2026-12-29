// Sliding hold-back stream redactor: prevents secrets split across streaming deltas from leaking.

export const MAX_STREAM_HOLD_BACK = 256;

export interface StreamRedactorOptions {
  redact: (text: string) => string;
  holdBack: number;
}

export interface StreamRedactor {
  push(delta: string): string;
  flush(): string;
}

export function computeSecretHoldBack(
  secrets: readonly string[],
  maxHoldBack = MAX_STREAM_HOLD_BACK,
): number {
  let maxLen = 0;
  for (const s of secrets) {
    if (s.length >= 6 && s.length > maxLen) {
      maxLen = s.length;
    }
  }
  return Math.min(maxLen, Math.max(0, Math.floor(maxHoldBack)));
}

// CONTRACT: Holds back the trailing (holdBack - 1) characters so any match of length <= holdBack
// that starts before the cut point is fully inside the buffer and redacted before emission.
export function createStreamRedactor(opts: StreamRedactorOptions): StreamRedactor {
  const holdBack = Math.max(0, Math.floor(opts.holdBack));
  if (holdBack <= 1) {
    return {
      push(delta: string): string {
        return delta ? opts.redact(delta) : "";
      },
      flush(): string {
        return "";
      },
    };
  }

  const keep = holdBack - 1;
  let buffer = "";

  return {
    push(delta: string): string {
      if (!delta) return "";
      buffer += delta;
      const redacted = opts.redact(buffer);
      if (redacted.length <= keep) {
        buffer = redacted;
        return "";
      }
      const emitLen = redacted.length - keep;
      const out = redacted.slice(0, emitLen);
      buffer = redacted.slice(emitLen);
      return out;
    },
    flush(): string {
      if (!buffer) return "";
      const out = opts.redact(buffer);
      buffer = "";
      return out;
    },
  };
}
