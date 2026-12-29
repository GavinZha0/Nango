// Opt-in proactive rule engine.
// CONTRACT: Disabled by default; notification-only events and idle boards spend zero tokens.
import { matchesWaitCondition, type NangoKernel } from "@nango/kernel";
import type { InboxRecord, TaskRecord } from "@nango/shared";
import type { ResolvedSubmissionTarget } from "../harness/target-resolver.js";

export interface ProactiveRuleConfig {
  id: string;
  enabled: boolean;
  eventTypes: readonly string[];
  targetAgentId: string;
  goalTemplate?: string;
  cooldownMs?: number;
  maxTasksPerHour?: number;
}

const DEFAULT_COOLDOWN_MS = 5 * 60_000;
const DEFAULT_MAX_TASKS_PER_HOUR = 6;
const HOUR_MS = 60 * 60_000;

export class ProactiveRuleEngine {
  private readonly kernel: NangoKernel;
  private readonly getRule: () => ProactiveRuleConfig;
  private readonly resolveTarget: (agentId: string) => ResolvedSubmissionTarget;
  private readonly lastTriggeredBySession = new Map<string, number>();
  private readonly triggerTimestamps: number[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastWarnError: string | null = null;

  constructor(opts: {
    kernel: NangoKernel;
    rule: ProactiveRuleConfig | (() => ProactiveRuleConfig);
    resolveTarget: (agentId: string) => ResolvedSubmissionTarget;
  }) {
    this.kernel = opts.kernel;
    this.getRule =
      typeof opts.rule === "function" ? opts.rule : () => opts.rule as ProactiveRuleConfig;
    this.resolveTarget = opts.resolveTarget;
  }

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.evaluate();
        this.lastWarnError = null;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message !== this.lastWarnError) {
          this.lastWarnError = message;
          console.warn("[ProactiveRuleEngine] evaluate failed:", message);
        }
      }
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  evaluate(now = Date.now()): TaskRecord[] {
    const rule = this.getRule();
    // CONTRACT: Opt-in only — disabled rule creates zero tasks and spends zero tokens.
    if (!rule.enabled || rule.eventTypes.length === 0) return [];

    // Resolve target once up front before scanning or consuming any inbox events.
    const resolved = this.resolveTarget(rule.targetAgentId);

    const allowedTypes = new Set(rule.eventTypes);
    const cooldownMs = rule.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    const maxPerHour = rule.maxTasksPerHour ?? DEFAULT_MAX_TASKS_PER_HOUR;

    // Prune rolling 1-hour rate window.
    while (this.triggerTimestamps.length > 0 && now - this.triggerTimestamps[0]! > HOUR_MS) {
      this.triggerTimestamps.shift();
    }

    const sleepingTasks = this.kernel.store.listTasks({ status: "sleeping" });
    const reservedReceiptIds = this.kernel.inbox.reservedReceiptIds();
    const unread = this.kernel.store.listInbox({ status: "unread" });

    // Coalesce eligible unhandled events per session.
    const bySession = new Map<string, InboxRecord[]>();
    for (const item of unread) {
      if (!allowedTypes.has(item.eventType)) continue;
      // Never trigger on internal notification-only, task_result, or steering/followup/interaction events.
      if (
        item.source === "steering" ||
        item.source === "followup" ||
        item.source === "interaction" ||
        item.source === "task_result"
      ) {
        continue;
      }
      // Never steal events already reserved by a woken non-terminal task's wakeReceiptId.
      if (reservedReceiptIds.has(item.id)) continue;
      // Prevent self-triggering loops from events originated by proactive tasks.
      const payload = (item.payload ?? {}) as Record<string, unknown>;
      if (payload.proactiveRuleId) continue;
      // Never steal events already owned by an active sleeping wait.
      const ownedByWait = sleepingTasks.some(
        (t) =>
          t.sessionId === item.sessionId &&
          t.waitFor !== null &&
          matchesWaitCondition(t.waitFor, item),
      );
      if (ownedByWait) continue;

      const list = bySession.get(item.sessionId) ?? [];
      list.push(item);
      bySession.set(item.sessionId, list);
    }

    const created: TaskRecord[] = [];
    for (const [sessionId, items] of bySession) {
      if (this.triggerTimestamps.length >= maxPerHour) break;
      const lastAt = this.lastTriggeredBySession.get(sessionId);
      if (lastAt !== undefined && now - lastAt < cooldownMs) continue;

      const session = this.kernel.store.getSession(sessionId);
      if (!session) continue;

      const clientRequestId = `proactive:${rule.id}:${sessionId}:${items[0]!.id}`;
      // SECURITY: Never concatenate untrusted event payloads into goal; pass them via input.inboxEvents
      // so AgentLoop injects them through formatInboxAsData() as untrusted read_inbox tool data.
      const goal =
        rule.goalTemplate ??
        `Handle ${items.length} coalesced event(s): ${items.map((i) => i.eventType).join(", ")}`;

      const task = this.kernel.db.tx(() => {
        const existing = this.kernel.store.getTaskByClientRequestId(sessionId, clientRequestId);
        this.kernel.store.markInboxStatus(
          items.map((i) => i.id),
          "consumed",
        );
        if (existing) return existing;
        return this.kernel.store.createTask({
          sessionId,
          agentId: resolved.agentId,
          executorKind: resolved.executorKind,
          strategy: resolved.strategy,
          approvalMode: resolved.approvalMode,
          approvalModeSource: resolved.approvalModeSource,
          title: `[Proactive] ${rule.id}`,
          goal,
          input: {
            proactiveRuleId: rule.id,
            eventIds: items.map((i) => i.id),
            inboxEvents: items.map((i) => ({
              id: i.id,
              source: i.source,
              eventType: i.eventType,
              payload: i.payload,
              createdAt: i.createdAt,
            })),
          },
          deliveryMode: "notify",
          unattended: true,
          clientRequestId,
          status: "queued",
        });
      });

      this.lastTriggeredBySession.set(sessionId, now);
      this.triggerTimestamps.push(now);
      this.kernel.scheduleTask(task.id);
      created.push(task);
    }

    return created;
  }
}
