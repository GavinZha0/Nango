import type { CanonicalEvent, Executor, OrchestrationStrategy, RunContext } from "@nango/shared";
import { NangoError } from "@nango/shared";

export class BuiltinExecutor implements Executor {
  readonly kind = "builtin";
  private readonly strategies = new Map<string, OrchestrationStrategy>();
  private readonly controllers = new Map<string, AbortController>();

  registerStrategy(strategy: OrchestrationStrategy): void {
    this.strategies.set(strategy.id, strategy);
  }

  async discoverCapabilities() {
    return { streaming: true, asyncTasks: true, hitl: true, resume: true };
  }

  async *start(ctx: RunContext, signal: AbortSignal): AsyncIterable<CanonicalEvent> {
    const strategy = this.strategies.get(ctx.task.strategy) ?? this.strategies.get("react");
    if (!strategy) {
      throw new NangoError("NOT_FOUND", `No strategy registered for '${ctx.task.strategy}'`);
    }
    this.controllers.set(ctx.run.id, new AbortController());
    try {
      await strategy.execute(ctx, signal);
    } finally {
      this.controllers.delete(ctx.run.id);
    }
  }

  async cancel(runId: string): Promise<void> {
    this.controllers.get(runId)?.abort();
    this.controllers.delete(runId);
  }
}
