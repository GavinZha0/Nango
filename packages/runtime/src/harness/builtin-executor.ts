import type {
  CanonicalEvent,
  Executor,
  OrchestrationStrategy,
  RunContext,
  RunOutcome,
} from "@nango/shared";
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

  start(ctx: RunContext, signal: AbortSignal): AsyncIterable<CanonicalEvent, RunOutcome> {
    const strategy = this.strategies.get(ctx.task.strategy);
    if (!strategy) {
      throw new NangoError(
        "INVALID_STATE",
        `Unknown orchestration strategy: '${ctx.task.strategy}'`,
      );
    }
    const strategyId = strategy.id;
    const strategyVersion = strategy.version ?? "1";
    return {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          const startedAt = Date.now();
          const result = await strategy.execute(ctx, signal);
          const metrics = {
            strategyId,
            strategyVersion,
            durationMs: Math.max(0, Date.now() - startedAt),
            ...(result.metrics ?? {}),
          };
          const outcome: RunOutcome =
            result.status === "completed"
              ? { status: "completed", summary: result.summary, usage: result.usage, metrics }
              : result.status === "failed"
                ? {
                    status: "failed",
                    ...(result.summary !== undefined ? { summary: result.summary } : {}),
                    error: result.error ?? "strategy_failed",
                    ...(result.errorDetail ? { errorDetail: result.errorDetail } : {}),
                    ...(result.usage ? { usage: result.usage } : {}),
                    metrics,
                  }
                : result.status === "cancelled"
                  ? {
                      status: "cancelled",
                      error: result.error ?? "cancelled",
                      ...(result.usage ? { usage: result.usage } : {}),
                      metrics,
                    }
                  : result.status === "interrupted"
                    ? { status: "interrupted" }
                    : { status: "suspended" };
          return { value: outcome, done: true };
        },
      }),
    };
  }

  async cancel(_runId: string): Promise<void> {
    // Cancellation is driven by the kernel's per-run AbortSignal passed to start().
  }
}
