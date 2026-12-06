/**
 * Keyed pending-resolver registry for Human-in-the-Loop (HITL) frontend tools.
 *
 * Kept free of React and `@copilotkit/*` imports so unit tests can exercise it
 * directly in Node without pulling CSS bundles.
 */

/** Sentinel resolved on the handler's Promise when the user navigates
 *  away or stops generation without answering (HITL tools only). */
export const HITL_CANCELLED = "__hitl_cancelled__";

/** Prompt fragment appended to every HITL tool description, telling
 *  the LLM how to interpret the cancellation sentinel. */
export const HITL_CANCELLED_NOTE =
  ` If the result is "${HITL_CANCELLED}", the user navigated away without answering — treat it as "declined to answer" and proceed with a sensible default or ask again.`;

interface PendingHitlEntry {
  resolve: (value: unknown) => void;
  cleanup: () => void;
}

/**
 * Maps `toolCallId -> { resolve, cleanup }` instead of a FIFO array so
 * concurrent calls to the same HITL tool can be answered in any order,
 * and cooperates with `context.signal` (`AbortSignal`) so clicking Stop
 * cancels pending prompts immediately with {@link HITL_CANCELLED}.
 */
export class HitlPendingRegistry {
  private readonly pending = new Map<string, PendingHitlEntry>();

  get size(): number {
    return this.pending.size;
  }

  register(toolCallId: string, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.resolve(HITL_CANCELLED);
    }

    const existing = this.pending.get(toolCallId);
    if (existing) {
      this.pending.delete(toolCallId);
      existing.cleanup();
      existing.resolve(HITL_CANCELLED);
    }

    return new Promise((resolve) => {
      let cleanup = () => {};
      if (signal) {
        const onAbort = () => {
          const entry = this.pending.get(toolCallId);
          if (!entry) return;
          this.pending.delete(toolCallId);
          entry.resolve(HITL_CANCELLED);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      this.pending.set(toolCallId, { resolve, cleanup });
    });
  }

  respond(toolCallId: string, value: unknown): boolean {
    const entry = this.pending.get(toolCallId);
    if (!entry) return false;
    this.pending.delete(toolCallId);
    entry.cleanup();
    entry.resolve(value);
    return true;
  }

  cancelAll(): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      entry.cleanup();
      entry.resolve(HITL_CANCELLED);
    }
  }
}
