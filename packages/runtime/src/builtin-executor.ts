import type { CanonicalEvent, Executor, OrchestrationStrategy, RunContext } from "@nango/shared";
import { NangoError } from "@nango/shared";

export class BuiltinExecutor implements Executor {
  readonly kind = "builtin";
  private readonly strategies = new Map<string, OrchestrationStrategy>();

  registerStrategy(strategy: OrchestrationStrategy): void {
    this.strategies.set(strategy.id, strategy);
  }

  async discoverCapabilities() {
    return { streaming: true, asyncTasks: true, hitl: true, resume: true };
  }

  start(ctx: RunContext, signal: AbortSignal): AsyncIterable<CanonicalEvent> {
    const strategy = this.strategies.get(ctx.task.strategy) ?? this.strategies.get("react");
    if (!strategy) {
      throw new NangoError("NOT_FOUND", `No strategy registered for '${ctx.task.strategy}'`);
    }
    return {
      [Symbol.asyncIterator]: () => {
        let done = false;
        return {
          next: async () => {
            if (!done) {
              done = true;
              await strategy.execute(ctx, signal);
            }
            return { value: undefined as never, done: true };
          },
        };
      },
    };
  }

  async cancel(_runId: string): Promise<void> {
    // Cancellation is driven by the kernel's per-run AbortSignal passed to start().
  }
}
