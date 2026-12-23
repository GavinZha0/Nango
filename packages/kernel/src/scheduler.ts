// Per-session FIFO lane queue + global concurrency cap (OpenClaw pattern).

interface QueuedJob {
  sessionId: string;
  taskId: string;
  work: () => Promise<void>;
}

export class LaneScheduler {
  readonly maxConcurrentRuns: number;
  private activeCount = 0;
  private readonly activeSessions = new Set<string>();
  private readonly queuedTaskIds = new Set<string>();
  private readonly queues = new Map<string, QueuedJob[]>();
  private readonly laneOrder: string[] = [];
  private shuttingDown = false;
  private readonly idleResolvers: Array<() => void> = [];

  constructor(maxConcurrentRuns = 4) {
    this.maxConcurrentRuns = maxConcurrentRuns;
  }

  enqueue(sessionId: string, taskId: string, work: () => Promise<void>): void {
    if (this.shuttingDown) return;
    if (this.queuedTaskIds.has(taskId)) return;
    let q = this.queues.get(sessionId);
    if (!q) {
      q = [];
      this.queues.set(sessionId, q);
      this.laneOrder.push(sessionId);
    }
    this.queuedTaskIds.add(taskId);
    q.push({ sessionId, taskId, work });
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
      const idx = this.laneOrder.findIndex(
        (sid) => !this.activeSessions.has(sid) && (this.queues.get(sid)?.length ?? 0) > 0,
      );
      if (idx === -1) break;
      const [sessionId] = this.laneOrder.splice(idx, 1);
      if (!sessionId) break;
      const q = this.queues.get(sessionId);
      const job = q?.shift();
      if (!job) continue;
      this.queuedTaskIds.delete(job.taskId);
      if (q && q.length > 0) this.laneOrder.push(sessionId);
      else this.queues.delete(sessionId);

      this.activeSessions.add(sessionId);
      this.activeCount++;
      void this.runJob(job);
    }
  }

  private async runJob(job: QueuedJob): Promise<void> {
    try {
      await job.work();
    } finally {
      this.activeSessions.delete(job.sessionId);
      this.activeCount--;
      this.pump();
      if (this.activeCount === 0 && this.getQueuedCount() === 0) {
        const resolvers = this.idleResolvers.splice(0);
        for (const r of resolvers) r();
      }
    }
  }
}
