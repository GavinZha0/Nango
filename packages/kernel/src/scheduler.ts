// Per-session FIFO lane queue + global & per-user concurrency caps (OpenClaw pattern).
import { DEFAULT_USER_ID } from "@nango/shared";

interface QueuedJob {
  sessionId: string;
  taskId: string;
  userId: string;
  work: () => Promise<void>;
}

export class LaneScheduler {
  readonly maxConcurrentRuns: number;
  readonly maxConcurrentRunsPerUser: number;
  private activeCount = 0;
  private readonly activeSessions = new Set<string>();
  private readonly activePerUser = new Map<string, number>();
  private readonly queuedTaskIds = new Set<string>();
  private readonly queues = new Map<string, QueuedJob[]>();
  private readonly laneOrder: string[] = [];
  private shuttingDown = false;
  private readonly idleResolvers: Array<() => void> = [];

  constructor(maxConcurrentRuns = 4, maxConcurrentRunsPerUser?: number) {
    this.maxConcurrentRuns = maxConcurrentRuns;
    this.maxConcurrentRunsPerUser = maxConcurrentRunsPerUser ?? maxConcurrentRuns;
  }

  enqueue(
    sessionId: string,
    taskId: string,
    work: () => Promise<void>,
    userId = DEFAULT_USER_ID,
  ): void {
    if (this.shuttingDown) return;
    if (this.queuedTaskIds.has(taskId)) return;
    let q = this.queues.get(sessionId);
    if (!q) {
      q = [];
      this.queues.set(sessionId, q);
      this.laneOrder.push(sessionId);
    }
    this.queuedTaskIds.add(taskId);
    q.push({ sessionId, taskId, userId, work });
    this.pump();
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  getQueuedCount(): number {
    let total = 0;
    for (const q of this.queues.values()) total += q.length;
    return total;
  }

  async drain(): Promise<void> {
    this.shuttingDown = true;
    this.queues.clear();
    this.queuedTaskIds.clear();
    this.laneOrder.length = 0;
    if (this.activeCount === 0) return;
    await new Promise<void>((resolve) => this.idleResolvers.push(resolve));
  }

  async waitForIdle(): Promise<void> {
    if (this.activeCount === 0 && this.getQueuedCount() === 0) return;
    await new Promise<void>((resolve) => this.idleResolvers.push(resolve));
  }

  private pump(): void {
    while (this.activeCount < this.maxConcurrentRuns && this.laneOrder.length > 0) {
      const idx = this.laneOrder.findIndex((sid) => {
        if (this.activeSessions.has(sid)) return false;
        const head = this.queues.get(sid)?.[0];
        if (!head) return false;
        return (this.activePerUser.get(head.userId) ?? 0) < this.maxConcurrentRunsPerUser;
      });
      if (idx === -1) break;
      const [sessionId] = this.laneOrder.splice(idx, 1);
      if (!sessionId) break;
      const q = this.queues.get(sessionId);
      const job = q?.shift();
      if (!job) continue;
      this.queuedTaskIds.delete(job.taskId);
      if (q && q.length > 0) this.laneOrder.push(sessionId);
      else this.queues.delete(sessionId);

      this.activeSessions.add(job.sessionId);
      this.activePerUser.set(job.userId, (this.activePerUser.get(job.userId) ?? 0) + 1);
      this.activeCount++;
      void this.runJob(job);
    }
  }

  private async runJob(job: QueuedJob): Promise<void> {
    try {
      await job.work();
    } finally {
      this.activeSessions.delete(job.sessionId);
      const remaining = (this.activePerUser.get(job.userId) ?? 1) - 1;
      if (remaining <= 0) this.activePerUser.delete(job.userId);
      else this.activePerUser.set(job.userId, remaining);
      this.activeCount--;
      this.pump();
      if (this.activeCount === 0 && this.getQueuedCount() === 0) {
        const resolvers = this.idleResolvers.splice(0);
        for (const r of resolvers) r();
      }
    }
  }
}
