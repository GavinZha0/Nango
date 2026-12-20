// Dual queue modeled on pi-agent-core: mid-turn steering vs post-settlement follow-up.
export interface QueuedTurn {
  id: string;
  text: string;
  createdAt: string;
}

export class TurnQueue {
  private readonly steering: Map<string, QueuedTurn[]> = new Map();
  private readonly followUps: Map<string, QueuedTurn[]> = new Map();

  enqueueSteering(sessionId: string, item: QueuedTurn): void {
    const list = this.steering.get(sessionId) ?? [];
    list.push(item);
    this.steering.set(sessionId, list);
  }

  drainSteering(sessionId: string): QueuedTurn[] {
    const list = this.steering.get(sessionId);
    if (!list || list.length === 0) return [];
    this.steering.delete(sessionId);
    return list;
  }

  enqueueFollowUp(sessionId: string, item: QueuedTurn): void {
    const list = this.followUps.get(sessionId) ?? [];
    list.push(item);
    this.followUps.set(sessionId, list);
  }

  shiftFollowUp(sessionId: string): QueuedTurn | undefined {
    const list = this.followUps.get(sessionId);
    if (!list || list.length === 0) return undefined;
    const item = list.shift();
    if (list.length === 0) this.followUps.delete(sessionId);
    return item;
  }
}
