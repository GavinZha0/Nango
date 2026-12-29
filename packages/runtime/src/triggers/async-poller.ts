// Unified background poller waking sleeping async tasks (A2A, REST jobs, MCP tasks, Sandbox).
import type { NangoKernel } from "@nango/kernel";
import type { TaskRecord } from "@nango/shared";

export interface AsyncJobPollOutcome {
  state: "running" | "input_required" | "auth_required" | "completed" | "failed";
  eventType?: string;
  dedupeKey?: string;
  payload?: unknown;
}

export type AsyncJobPollHandler = (
  task: TaskRecord,
  meta: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<AsyncJobPollOutcome>;

export interface AsyncJobPollerOptions {
  kernel: NangoKernel;
  tickIntervalMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  pollTimeoutMs?: number;
  maxConcurrentPolls?: number;
}

interface BackoffEntry {
  intervalMs: number;
  nextPollAt: number;
}

export class AsyncJobPoller {
  private readonly kernel: NangoKernel;
  private readonly tickIntervalMs: number;
  private readonly minBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly pollTimeoutMs: number;
  private readonly maxConcurrentPolls: number;
  private readonly handlers = new Map<string, AsyncJobPollHandler>();
  private readonly backoff = new Map<string, BackoffEntry>();
  private readonly inFlight = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(opts: AsyncJobPollerOptions) {
    this.kernel = opts.kernel;
    this.tickIntervalMs = opts.tickIntervalMs ?? 1000;
    this.minBackoffMs = opts.minBackoffMs ?? 1000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 10_000;
    this.pollTimeoutMs = opts.pollTimeoutMs ?? 15_000;
    this.maxConcurrentPolls = Math.max(1, opts.maxConcurrentPolls ?? 5);
  }

  register(kind: string, handler: AsyncJobPollHandler): void {
    this.handlers.set(kind, handler);
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.backoff.clear();
  }

  async tick(now = Date.now()): Promise<void> {
    if (this.stopped) return;
    const sleeping = this.kernel.store.listTasks({ status: "sleeping" });
    const activeIds = new Set(sleeping.map((t) => t.id));
    for (const id of [...this.backoff.keys()]) {
      if (!activeIds.has(id)) this.backoff.delete(id);
    }

    const jobs: Array<Promise<void>> = [];
    for (const task of sleeping) {
      if (this.inFlight.size + jobs.length >= this.maxConcurrentPolls) break;
      const meta = task.waitFor?.meta;
      const kind = typeof meta?.kind === "string" ? meta.kind : undefined;
      if (!kind || !meta) continue;
      const handler = this.handlers.get(kind);
      if (!handler || this.inFlight.has(task.id)) continue;

      const entry = this.backoff.get(task.id);
      if (entry && now < entry.nextPollAt) continue;

      jobs.push(this.pollOne(task, kind, meta, handler));
    }

    if (jobs.length > 0) {
      await Promise.allSettled(jobs);
    }
  }

  private async pollOne(
    task: TaskRecord,
    kind: string,
    meta: Record<string, unknown>,
    handler: AsyncJobPollHandler,
  ): Promise<void> {
    this.inFlight.add(task.id);
    // CONTRACT: Capture wait identity before polling so late results cannot wake a superseded wait.
    const waitUpdatedAt = task.updatedAt;
    const waitTimeoutAt = task.waitFor?.timeoutAt ?? null;
    try {
      const outcome = await handler(task, meta, AbortSignal.timeout(this.pollTimeoutMs));
      if (this.stopped) return;
      const latest = this.kernel.store.getTask(task.id);
      if (
        !latest ||
        latest.status !== "sleeping" ||
        latest.updatedAt !== waitUpdatedAt ||
        (latest.waitFor?.timeoutAt ?? null) !== waitTimeoutAt
      ) {
        this.backoff.delete(task.id);
        return;
      }
      if (outcome.state === "running") {
        this.scheduleNext(task.id);
        return;
      }

      const runs = this.kernel.store.listRuns({ taskId: task.id });
      const attemptNo = runs[runs.length - 1]?.attemptNo ?? 0;
      const jobId =
        typeof meta.remoteTaskId === "string"
          ? meta.remoteTaskId
          : typeof meta.jobId === "string"
            ? meta.jobId
            : task.id;
      const eventType =
        outcome.eventType ?? (kind === "a2a" ? "a2a.task.updated" : `${kind}.job.completed`);
      const dedupeKey = outcome.dedupeKey ?? `${kind}:${jobId}:a${attemptNo}:${outcome.state}`;
      const { inserted } = this.kernel.submitInboxEvent({
        sessionId: task.sessionId,
        source: "trigger",
        eventType,
        dedupeKey,
        payload: {
          ...meta,
          kind,
          state: outcome.state,
          ...(outcome.payload !== undefined ? { data: outcome.payload } : {}),
        },
      });
      if (inserted) {
        this.backoff.delete(task.id);
      } else {
        this.scheduleNext(task.id);
      }
    } catch {
      // Transient network errors back off and retry on next window.
      this.scheduleNext(task.id);
    } finally {
      this.inFlight.delete(task.id);
    }
  }

  private scheduleNext(taskId: string): void {
    const prev = this.backoff.get(taskId);
    const nextInterval = prev
      ? Math.min(prev.intervalMs * 2, this.maxBackoffMs)
      : this.minBackoffMs;
    this.backoff.set(taskId, {
      intervalMs: nextInterval,
      nextPollAt: Date.now() + nextInterval,
    });
  }
}
