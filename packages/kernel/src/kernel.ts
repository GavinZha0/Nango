// Micro-kernel facade combining store, recovery, scheduler, inbox/outbox, security, and 7 primitives.
import { EventEmitter } from "node:events";
import { join } from "node:path";
import type {
  CanonicalEvent,
  DeliveryChannel,
  Executor,
  InteractionRecord,
  NewInboxEvent,
  RunContext,
  SessionKind,
  SessionRecord,
  TaskRecord,
  TaskStrategy,
  TokenUsage,
} from "@nango/shared";
import { DEFAULT_USER_ID, NangoError, createId, isTerminalTaskStatus } from "@nango/shared";
import { BlobStore } from "./db/blobs.js";
import { openKernelDb, type KernelDb } from "./db/client.js";
import { InboxManager, OutboxDispatcher } from "./inbox-outbox.js";
import { createPrimitives } from "./primitives.js";
import { markGracefulShutdown, recoverOnBoot, type RecoveryReport } from "./recovery.js";
import { LaneScheduler } from "./scheduler.js";
import { SecurityGateway } from "./security.js";
import { KernelStore } from "./store.js";

export interface KernelOptions {
  dataDir: string;
  dbPath?: string;
  maxConcurrentRuns?: number;
  maxConcurrentRunsPerUser?: number;
  defaultAgentId?: string;
  defaultNotifyChannels?: string[];
  blobThresholdBytes?: number;
  resolveExecutorKind?: (agentId: string) => string | null;
}

interface ActiveRunHandle {
  runId: string;
  task: TaskRecord;
  controller: AbortController;
}

export class NangoKernel extends EventEmitter {
  readonly db: KernelDb;
  readonly blobs: BlobStore;
  readonly store: KernelStore;
  readonly scheduler: LaneScheduler;
  readonly inbox: InboxManager;
  readonly outbox: OutboxDispatcher;
  readonly security: SecurityGateway;
  readonly defaultAgentId: string;
  readonly defaultNotifyChannels: readonly string[];

  private readonly executors = new Map<string, Executor>();
  private readonly activeRuns = new Map<string, ActiveRunHandle>();
  private readonly resolveExecutorKindFn?: (agentId: string) => string | null;
  private timeoutTimer: ReturnType<typeof setInterval> | null = null;
  private booted = false;

  constructor(opts: KernelOptions) {
    super();
    this.db = openKernelDb(opts.dbPath ?? join(opts.dataDir, "nango.db"));
    this.blobs = new BlobStore(join(opts.dataDir, "blobs"), opts.blobThresholdBytes);
    this.store = new KernelStore(this.db, this.blobs);
    this.scheduler = new LaneScheduler(opts.maxConcurrentRuns ?? 4, opts.maxConcurrentRunsPerUser);
    this.inbox = new InboxManager(this.store);
    this.outbox = new OutboxDispatcher(this.store);
    this.security = new SecurityGateway();
    this.security.pinBlockedPath(opts.dataDir);
    this.defaultAgentId = opts.defaultAgentId ?? "supervisor";
    this.defaultNotifyChannels =
      opts.defaultNotifyChannels && opts.defaultNotifyChannels.length > 0
        ? [...opts.defaultNotifyChannels]
        : ["desktop"];
    this.resolveExecutorKindFn = opts.resolveExecutorKind;
  }

  registerExecutor(executor: Executor): void {
    this.executors.set(executor.kind, executor);
  }

  hasExecutor(kind: string): boolean {
    return this.executors.has(kind);
  }

  registerDeliveryChannel(channel: DeliveryChannel): void {
    this.outbox.register(channel);
  }

  boot(): RecoveryReport {
    const report = recoverOnBoot(this.store);
    this.booted = true;
    // Resume any tasks left queued (e.g. requeued by graceful shutdown or resolved interactions).
    for (const task of this.store.listTasks({ status: "queued" })) {
      this.scheduleTask(task.id);
    }
    if (!this.timeoutTimer) {
      this.timeoutTimer = setInterval(() => this.tickTimeouts(), 1000);
      this.timeoutTimer.unref();
    }
    return report;
  }

  tickTimeouts(nowIso?: string): TaskRecord[] {
    const woken = this.inbox.checkTimeouts(nowIso);
    for (const t of woken) this.scheduleTask(t.id);
    const expired = this.store.expirePendingInteractions(nowIso);
    for (const t of expired) this.handleTaskTerminal(t);
    void this.outbox.flush();
    return woken;
  }

  async shutdown(): Promise<void> {
    if (this.timeoutTimer) {
      clearInterval(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    const active = [...this.activeRuns.values()].map((h) => ({ runId: h.runId, task: h.task }));
    for (const h of this.activeRuns.values()) {
      h.controller.abort(new NangoError("ABORTED", "graceful_shutdown"));
    }
    await this.scheduler.drain();
    markGracefulShutdown(this.store, active);
    this.db.close();
  }

  createSession(input?: {
    id?: string;
    userId?: string;
    kind?: SessionKind;
    activeAgentId?: string;
    workingDir?: string | null;
  }): SessionRecord {
    return this.store.createSession({
      id: input?.id,
      userId: input?.userId ?? DEFAULT_USER_ID,
      kind: input?.kind ?? "chat",
      activeAgentId: input?.activeAgentId ?? this.defaultAgentId,
      workingDir: input?.workingDir ?? null,
    });
  }

  submitTask(input: {
    sessionId: string;
    userId?: string;
    title: string;
    goal: string;
    agentId?: string | null;
    executorKind?: string | null;
    scheduleId?: string | null;
    input?: unknown;
    strategy?: TaskStrategy;
    workingDir?: string | null;
    parentTaskId?: string | null;
    joinGroupId?: string | null;
    deliveryMode?: "notify" | "continue" | "join_all";
    unattended?: boolean;
  }): TaskRecord {
    if (input.userId !== undefined) {
      this.store.assertSessionOwner(input.sessionId, input.userId);
    } else {
      this.store.getSessionOrThrow(input.sessionId);
    }
    const task = this.store.createTask({
      sessionId: input.sessionId,
      parentTaskId: input.parentTaskId ?? null,
      scheduleId: input.scheduleId ?? null,
      agentId: input.agentId ?? null,
      executorKind: input.executorKind ?? null,
      title: input.title,
      goal: input.goal,
      input: input.input,
      strategy: input.strategy ?? "react",
      joinGroupId: input.joinGroupId ?? null,
      deliveryMode: input.deliveryMode ?? "notify",
      workingDir: input.workingDir ?? null,
      unattended: input.unattended ?? input.parentTaskId != null,
      status: "queued",
    });
    this.scheduleTask(task.id);
    return task;
  }

  submitInboxEvent(event: NewInboxEvent): { inserted: boolean; wokenTasks: TaskRecord[] } {
    const res = this.inbox.enqueue(event);
    for (const t of res.wokenTasks) this.scheduleTask(t.id);
    return { inserted: res.inserted, wokenTasks: res.wokenTasks };
  }

  enqueueSteering(sessionId: string, text: string, userId?: string) {
    if (userId !== undefined) this.store.assertSessionOwner(sessionId, userId);
    else this.store.getSessionOrThrow(sessionId);
    const id = createId("str");
    const { record } = this.inbox.enqueue({
      sessionId,
      source: "steering",
      eventType: "steering.message",
      dedupeKey: `steering:${id}`,
      payload: { text },
    });
    return { id: record.id, text, createdAt: record.createdAt };
  }

  enqueueFollowUp(sessionId: string, text: string, userId?: string) {
    if (userId !== undefined) this.store.assertSessionOwner(sessionId, userId);
    else this.store.getSessionOrThrow(sessionId);
    const id = createId("flw");
    const { record } = this.inbox.enqueue({
      sessionId,
      source: "followup",
      eventType: "followup.message",
      dedupeKey: `followup:${id}`,
      payload: { text },
    });
    return { id: record.id, text, createdAt: record.createdAt };
  }

  resolveInteraction(interactionId: string, decision: unknown, userId?: string): InteractionRecord {
    const result = this.db.tx(() => {
      if (userId !== undefined) {
        this.store.assertInteractionOwner(interactionId, userId);
      }
      const resolved = this.store.resolveInteraction(interactionId, decision);
      const task = this.store.getTaskOrThrow(resolved.taskId);
      this.store.enqueueInbox({
        sessionId: task.sessionId,
        source: "interaction",
        eventType: "interaction.resolved",
        dedupeKey: `interaction_resolved:${interactionId}`,
        payload: { interactionId, toolCallId: resolved.toolCallId, kind: resolved.kind, decision },
      });
      // Only resume the task once ALL pending interactions for this step have been resolved.
      const remaining = this.store.listInteractions({ taskId: task.id, status: "pending" });
      const ready = remaining.length === 0;
      if (ready) {
        this.store.updateTask(task.id, { status: "queued" });
      }
      return { resolved, task, ready };
    });
    if (result.ready) {
      this.scheduleTask(result.task.id);
    }
    return result.resolved;
  }

  cancelTask(taskId: string, userId?: string): void {
    const task =
      userId !== undefined
        ? this.store.assertTaskOwner(taskId, userId)
        : this.store.getTaskOrThrow(taskId);
    if (isTerminalTaskStatus(task.status)) return;
    const now = new Date().toISOString();
    this.db.tx(() => {
      this.store.updateTask(taskId, { status: "cancelled", completedAt: now });
      this.store.cancelPendingInteractions(taskId);
      this.store.db.sqlite
        .prepare(
          `UPDATE run SET status = 'cancelled', finished_at = ? WHERE task_id = ? AND status IN ('running', 'waiting', 'sleeping')`,
        )
        .run(now, taskId);
    });
    let wasActive = false;
    for (const [runId, handle] of this.activeRuns) {
      if (handle.task.id === taskId) {
        wasActive = true;
        handle.controller.abort(new NangoError("ABORTED", "cancelled"));
        const runRec = this.store.getRun(runId);
        const exec = this.executors.get(runRec?.executorKind ?? "builtin");
        void exec?.cancel(runId, runRec?.externalRef);
      }
    }
    if (!wasActive) {
      const runs = this.store.listRuns({ taskId });
      const lastRun = runs[runs.length - 1];
      const ref = lastRun?.externalRef ?? this.store.getLastRunExternalRef(taskId);
      if (lastRun && ref) {
        const exec = this.executors.get(lastRun.executorKind);
        void exec?.cancel(lastRun.id, ref);
      }
      const hasSleeping =
        this.store.listTasks({ sessionId: task.sessionId, status: "sleeping" }).length > 0;
      this.store.updateSession(task.sessionId, { state: hasSleeping ? "sleeping" : "idle" });
      this.handleTaskTerminal(this.store.getTaskOrThrow(taskId));
      void this.outbox.flush();
    }
    const children = this.store.listTasks({ parentTaskId: taskId });
    for (const c of children) this.cancelTask(c.id);
  }

  retryTask(taskId: string, userId?: string): TaskRecord {
    const task =
      userId !== undefined
        ? this.store.assertTaskOwner(taskId, userId)
        : this.store.getTaskOrThrow(taskId);
    if (task.status !== "failed" && task.status !== "cancelled") {
      throw new NangoError("INVALID_STATE", `Cannot retry task in status '${task.status}'`);
    }
    this.store.updateTask(taskId, { status: "queued", error: null, completedAt: null });
    this.scheduleTask(taskId);
    return this.store.getTaskOrThrow(taskId);
  }

  getTaskBoard(filter?: string | { sessionId?: string; userId?: string }) {
    const normalized = typeof filter === "string" ? { sessionId: filter } : filter;
    const tasks = this.store.listTasks(normalized);
    return tasks.map((task) => ({
      task,
      runs: this.store.listRuns({ taskId: task.id }),
      pendingInteractions: this.store.listInteractions({ taskId: task.id, status: "pending" }),
    }));
  }

  scheduleTask(taskId: string): void {
    if (!this.booted) return;
    const task = this.store.getTask(taskId);
    if (!task || task.status !== "queued") return;
    const session = this.store.getSession(task.sessionId);
    this.scheduler.enqueue(
      task.sessionId,
      task.id,
      () => this.executeTask(task.id),
      session?.userId ?? DEFAULT_USER_ID,
    );
  }

  async waitForIdle(): Promise<void> {
    await this.scheduler.waitForIdle();
    await this.outbox.flush();
  }

  private async executeTask(taskId: string): Promise<void> {
    const task = this.store.getTask(taskId);
    if (!task || task.status !== "queued") return;

    const session = this.store.getSessionOrThrow(task.sessionId);
    const effectiveAgentId = task.agentId ?? session.activeAgentId;
    const executorKind =
      task.executorKind ??
      this.resolveExecutorKindFn?.(effectiveAgentId) ??
      (task.strategy === "external"
        ? "external"
        : task.strategy === "workflow"
          ? "workflow"
          : "builtin");
    const executor = this.executors.get(executorKind);
    if (!executor) {
      const msg = `No executor registered for '${executorKind}'`;
      this.store.updateTask(task.id, {
        status: "failed",
        error: msg,
        completedAt: new Date().toISOString(),
      });
      this.handleTaskTerminal(this.store.getTaskOrThrow(task.id));
      await this.outbox.flush();
      return;
    }

    const prevRuns = this.store.listRuns({ taskId: task.id });
    const resumeFromSleep = prevRuns[prevRuns.length - 1]?.status === "sleeping";

    const run = this.store.createRun({
      taskId: task.id,
      executorKind: executor.kind,
      agentId: effectiveAgentId,
    });
    this.store.updateTask(task.id, { status: "running" });
    this.store.updateSession(session.id, { state: "busy" });

    const controller = new AbortController();
    this.activeRuns.set(run.id, { runId: run.id, task, controller });

    let currentStep = run.stepCursor;
    const resumeInteractions: RunContext["resumeInteractions"] = this.store
      .getUnappliedResolvedInteractions(task.id)
      .map((item) => ({
        id: item.id,
        toolCallId: item.toolCallId,
        kind: item.kind,
        payload: item.payload,
        decision: item.decision,
      }));

    const emitCanonical = (event: CanonicalEvent) => {
      if (event.stepNo > currentStep) currentStep = event.stepNo;
      this.emit("event", event.userId ? event : { ...event, userId: session.userId });
    };

    const primitives = createPrimitives({
      store: this.store,
      inbox: this.inbox,
      sessionId: session.id,
      taskId: task.id,
      runId: run.id,
      stepNo: () => currentStep,
      scheduleTask: (id) => this.scheduleTask(id),
      onEvent: (type, payload, seq) =>
        emitCanonical({
          type,
          runId: run.id,
          taskId: task.id,
          sessionId: session.id,
          userId: session.userId,
          stepNo: currentStep,
          seq: seq ?? this.store.nextEventSeq(run.id),
          timestamp: new Date().toISOString(),
          payload,
        } as CanonicalEvent),
    });

    const isExternalExec = executor.kind !== "builtin";
    let wakeEvent: RunContext["wakeEvent"] = null;
    if (isExternalExec) {
      // External executors don't run agent-loop inbox draining; capture and consume prior
      // trigger/timeout wake events so a subsequent waitFor() won't match stale events.
      const staleWakes = this.store
        .listInbox({ sessionId: session.id, status: "unread" })
        .filter((i) => i.source === "trigger" || i.source === "cron");
      if (staleWakes.length > 0) {
        const latest = staleWakes[staleWakes.length - 1]!;
        wakeEvent = {
          eventType: latest.eventType,
          source: latest.source,
          payload: latest.payload,
        };
        this.store.markInboxStatus(
          staleWakes.map((i) => i.id),
          "consumed",
        );
      }
    }

    const ctx: RunContext = {
      sessionId: session.id,
      userId: session.userId,
      task: this.store.getTaskOrThrow(task.id),
      run,
      agentId: effectiveAgentId,
      workingDir: task.workingDir ?? session.workingDir,
      unattended: task.unattended,
      resumeFromSleep,
      wakeEvent,
      resumeInteractions,
      primitives,
      security: this.security,
      emit: emitCanonical,
      setExternalRef: (ref) => this.store.setRunExternalRef(run.id, ref),
    };

    const PERSISTED_EXTERNAL_EVENTS = new Set<CanonicalEvent["type"]>([
      "text.message",
      "reasoning.message",
      "tool.call",
      "tool.result",
      "run.finished",
    ]);
    let finishedSummary: string | undefined;
    let finishedUsage: TokenUsage | undefined;

    try {
      if (isExternalExec) {
        const hasUserTurn = this.store
          .listTaskEvents(task.id)
          .some(
            (e) =>
              e.eventType === "text.message" && (e.payload as { role?: string }).role === "user",
          );
        if (!hasUserTurn) {
          this.store.appendRunEvent(run.id, 0, "text.message", { role: "user", text: task.goal });
        }
        for (const r of resumeInteractions) {
          this.store.appendRunEvent(run.id, currentStep, "interaction.resolved", {
            interactionId: r.id,
            approved: (r.decision as { approved?: boolean } | null)?.approved === true,
            decision: r.decision,
          });
        }
      }

      for await (const event of executor.start(ctx, controller.signal)) {
        if (isExternalExec && PERSISTED_EXTERNAL_EVENTS.has(event.type)) {
          const persisted = this.store.appendRunEvent(
            run.id,
            event.stepNo,
            event.type,
            event.payload,
            event.raw,
          );
          if (event.type === "text.message" && event.payload.role === "assistant") {
            finishedSummary = event.payload.text.slice(0, 400);
          } else if (event.type === "run.finished") {
            if (event.payload.summary) finishedSummary = event.payload.summary;
            if (event.payload.usage) finishedUsage = event.payload.usage;
          }
          ctx.emit({
            ...event,
            seq: persisted.seq,
            payload: persisted.payload,
          } as CanonicalEvent);
        } else {
          ctx.emit(event);
        }
      }
      if (!controller.signal.aborted) {
        const latestTask = this.store.getTaskOrThrow(task.id);
        const now = new Date().toISOString();
        if (latestTask.status === "running") {
          this.store.updateTask(task.id, {
            status: "completed",
            completedAt: now,
            ...(finishedSummary !== undefined ? { outcomeSummary: finishedSummary } : {}),
          });
          this.store.db.sqlite
            .prepare(
              `UPDATE run SET status = 'completed', finished_at = ?, usage_json = COALESCE(?, usage_json) WHERE id = ? AND status = 'running'`,
            )
            .run(now, finishedUsage ? JSON.stringify(finishedUsage) : null, run.id);
        } else if (finishedUsage) {
          this.store.db.sqlite
            .prepare(`UPDATE run SET usage_json = COALESCE(?, usage_json) WHERE id = ?`)
            .run(JSON.stringify(finishedUsage), run.id);
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        const failEvt = this.db.tx(() => {
          this.store.db.sqlite
            .prepare(`UPDATE run SET status = 'failed', finished_at = ?, error = ? WHERE id = ?`)
            .run(new Date().toISOString(), msg, run.id);
          this.store.updateTask(task.id, {
            status: "failed",
            error: msg,
            completedAt: new Date().toISOString(),
          });
          const evt = this.store.appendRunEvent(run.id, currentStep, "run.failed", { error: msg });
          for (const channel of this.defaultNotifyChannels) {
            this.store.enqueueOutbox(task.id, channel, {
              type: "task.failed",
              userId: session.userId,
              taskId: task.id,
              error: msg,
            });
          }
          return evt;
        });
        emitCanonical({
          type: "run.failed",
          runId: run.id,
          taskId: task.id,
          sessionId: session.id,
          userId: session.userId,
          stepNo: currentStep,
          seq: failEvt.seq,
          timestamp: failEvt.createdAt,
          payload: { error: msg },
        });
      }
    } finally {
      this.activeRuns.delete(run.id);
      if (!(controller.signal.aborted && this.store.getTask(task.id)?.status === "running")) {
        const finalTask = this.store.getTaskOrThrow(task.id);
        const hasSleeping =
          this.store.listTasks({ sessionId: session.id, status: "sleeping" }).length > 0;
        const finalSessionState = hasSleeping ? "sleeping" : "idle";
        this.store.updateSession(session.id, { state: finalSessionState });

        if (isTerminalTaskStatus(finalTask.status)) {
          this.handleTaskTerminal(finalTask);
        }
        await this.outbox.flush();
        if (finalSessionState === "idle" && isTerminalTaskStatus(finalTask.status)) {
          const nextFollowUp = this.inbox.shiftFollowUpForSession(session.id);
          if (nextFollowUp) {
            const text = String((nextFollowUp.payload as { text?: string })?.text ?? "");
            if (text) {
              this.submitTask({
                sessionId: session.id,
                title: text.slice(0, 60),
                goal: text,
                strategy: "react",
              });
            }
          }
          this.emit("session.idle", session.id);
        }
      }
    }
  }

  private handleTaskTerminal(task: TaskRecord): void {
    if (task.deliveryMode === "notify") {
      const userId = this.store.getSession(task.sessionId)?.userId ?? DEFAULT_USER_ID;
      for (const channel of this.defaultNotifyChannels) {
        this.store.enqueueOutbox(task.id, channel, {
          type: `task.${task.status}`,
          userId,
          taskId: task.id,
          title: task.title,
          summary: task.outcomeSummary,
          error: task.error,
        });
      }
    }

    if (task.joinGroupId) {
      const joinState = this.inbox.checkJoinGroupCompletion(task.joinGroupId);
      if (joinState.completed && joinState.emitted && joinState.parentTaskId) {
        const parent = this.store.getTask(joinState.parentTaskId);
        if (parent && parent.status === "sleeping") {
          this.store.updateTask(parent.id, { status: "queued", waitFor: null });
          this.scheduleTask(parent.id);
        }
      }
    } else if (task.deliveryMode === "continue" && task.parentTaskId) {
      const parent = this.store.getTask(task.parentTaskId);
      if (parent) {
        const { wokenTasks } = this.inbox.enqueue({
          sessionId: parent.sessionId,
          source: "task_result",
          eventType: "subtask.completed",
          dedupeKey: `subtask_done:${task.id}`,
          payload: {
            taskId: task.id,
            title: task.title,
            status: task.status,
            summary: task.outcomeSummary,
          },
        });
        for (const t of wokenTasks) this.scheduleTask(t.id);
      }
    }
  }
}
