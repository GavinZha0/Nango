// Micro-kernel facade combining store, recovery, scheduler, inbox/outbox, security, and 7 primitives.
import { EventEmitter } from "node:events";
import { join } from "node:path";
import type {
  ApprovalMode,
  ApprovalModeSource,
  CanonicalEvent,
  DeliveryChannel,
  Executor,
  InteractionRecord,
  NewInboxEvent,
  RunContext,
  RunOutcome,
  SessionKind,
  SessionRecord,
  TaskRecord,
  TaskStrategy,
  TokenUsage,
} from "@nango/shared";
import { DEFAULT_USER_ID, NangoError, createId, isTerminalTaskStatus } from "@nango/shared";
import { BlobStore } from "./db/blobs.js";
import { openKernelDb, type KernelDb } from "./db/client.js";
import { DataDirLock } from "./db/lock.js";
import { InboxManager, OutboxDispatcher } from "./inbox-outbox.js";
import { finishRun, type FinishRunInput, type FinishRunResult } from "./lifecycle.js";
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
  private readonly dirLock: DataDirLock | null;
  private timeoutTimer: ReturnType<typeof setInterval> | null = null;
  private booted = false;

  constructor(opts: KernelOptions) {
    super();
    const dbPath = opts.dbPath ?? join(opts.dataDir, "nango.db");
    // CONTRACT: Acquire OS-released exclusive ownership of dataDir BEFORE opening mutable stores.
    this.dirLock = dbPath === ":memory:" ? null : DataDirLock.acquire(opts.dataDir);
    try {
      this.db = openKernelDb(dbPath);
    } catch (err) {
      this.dirLock?.release();
      throw err;
    }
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
    const report = recoverOnBoot(this.store, {
      inbox: this.inbox,
      defaultNotifyChannels: this.defaultNotifyChannels,
    });
    this.booted = true;
    // Resume any tasks left queued (e.g. requeued by graceful shutdown, resolved interactions, or boot reconciliation).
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
    for (const t of expired) {
      this.finishRun({ taskId: t.id, status: "failed", error: "interaction_expired" });
    }
    void this.outbox.flush();
    return woken;
  }

  finishRun(input: FinishRunInput): FinishRunResult {
    const res = finishRun(
      {
        store: this.store,
        inbox: this.inbox,
        defaultNotifyChannels: this.defaultNotifyChannels,
      },
      input,
    );
    if (res.terminalEvent) {
      this.emit("event", res.terminalEvent);
    }
    for (const id of res.wokenTaskIds) {
      this.scheduleTask(id);
    }
    return res;
  }

  setDaemonPort(port: number): void {
    this.dirLock?.setPort(port);
  }

  releaseLock(): void {
    this.dirLock?.release();
  }

  async shutdown(opts?: { releaseLock?: boolean }): Promise<void> {
    if (this.timeoutTimer) {
      clearInterval(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    const active = [...this.activeRuns.values()].map((h) => ({ runId: h.runId, task: h.task }));
    for (const h of this.activeRuns.values()) {
      h.controller.abort(new NangoError("ABORTED", "graceful_shutdown"));
    }
    await this.scheduler.drain();
    markGracefulShutdown(this.store, active, {
      inbox: this.inbox,
      defaultNotifyChannels: this.defaultNotifyChannels,
    });
    try {
      this.db.close();
    } finally {
      if (opts?.releaseLock !== false) {
        this.dirLock?.release();
      }
    }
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
    deliveryMode?: "notify" | "join_all";
    unattended?: boolean;
    approvalMode?: ApprovalMode | null;
    approvalModeSource?: ApprovalModeSource | null;
    clientRequestId?: string | null;
  }): TaskRecord {
    if (input.userId !== undefined) {
      this.store.assertSessionOwner(input.sessionId, input.userId);
    } else {
      this.store.getSessionOrThrow(input.sessionId);
    }
    const unattended = input.unattended ?? input.parentTaskId != null;
    // SECURITY: Scheduled/unattended tasks never receive a chat-level approval override.
    const approvalMode =
      unattended && input.approvalModeSource === "chat_override"
        ? null
        : (input.approvalMode ?? null);
    const approvalModeSource = approvalMode ? (input.approvalModeSource ?? "agent") : null;
    const { task, created } = this.db.tx(() => {
      if (input.clientRequestId) {
        const existing = this.store.getTaskByClientRequestId(
          input.sessionId,
          input.clientRequestId,
        );
        if (existing) return { task: existing, created: false };
      }
      const next = this.store.createTask({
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
        unattended,
        approvalMode,
        approvalModeSource,
        clientRequestId: input.clientRequestId ?? null,
        status: "queued",
      });
      return { task: next, created: true };
    });
    if (created) this.scheduleTask(task.id);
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

  resolveInteraction(
    interactionId: string,
    decision: unknown,
    userId?: string,
    clientRequestId?: string | null,
  ): InteractionRecord {
    const result = this.db.tx(() => {
      if (clientRequestId) {
        const deduped = this.store.getInteractionByClientRequestId(clientRequestId);
        if (deduped) {
          if (userId !== undefined) {
            this.store.assertInteractionOwner(deduped.id, userId);
          }
          return {
            resolved: deduped,
            task: this.store.getTaskOrThrow(deduped.taskId),
            ready: false,
          };
        }
      }
      if (userId !== undefined) {
        this.store.assertInteractionOwner(interactionId, userId);
      }
      const resolved = this.store.resolveInteraction(interactionId, decision, clientRequestId);
      const task = this.store.getTaskOrThrow(resolved.taskId);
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

    // Atomically commit cancellation, cancel pending interactions, deliver to parent, and enqueue deduped outbox.
    const res = this.finishRun({ taskId, status: "cancelled", error: "cancelled" });
    if (!res.transitioned) return;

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
    }
    void this.outbox.flush();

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
      this.finishRun({ taskId: task.id, status: "failed", error: msg });
      await this.outbox.flush();
      return;
    }

    const prevRuns = this.store.listRuns({ taskId: task.id });
    const resumeFromSleep = prevRuns[prevRuns.length - 1]?.status === "sleeping";

    // CONTRACT: Atomically claim queued task, create run, record chat approval override, and mark session busy.
    const run = this.db.tx(() => {
      const claimed = this.db.sqlite
        .prepare(
          `UPDATE task SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'`,
        )
        .run(new Date().toISOString(), task.id);
      if (Number(claimed.changes) !== 1) return null;
      const created = this.store.createRun({
        taskId: task.id,
        executorKind: executor.kind,
        agentId: effectiveAgentId,
      });
      if (task.approvalMode && task.approvalModeSource === "chat_override") {
        this.store.appendRunEvent(created.id, 0, "policy.approval_mode", {
          approvalMode: task.approvalMode,
          source: task.approvalModeSource,
          userId: session.userId,
          taskId: task.id,
        });
      }
      this.store.updateSession(session.id, { state: "busy" });
      return created;
    });
    if (!run) return;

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
    if (task.wakeReceiptId) {
      // Read and consume only the exact wake receipt bound to this task so session inbox draining
      // never re-injects the same event a second time.
      this.db.tx(() => {
        const receipt = this.store.getInbox(task.wakeReceiptId!);
        if (receipt) {
          wakeEvent = {
            eventType: receipt.eventType,
            source: receipt.source,
            payload: receipt.payload,
          };
          if (receipt.status === "unread") {
            this.store.markInboxStatus([receipt.id], "consumed");
          }
        }
        this.store.updateTask(task.id, { wakeReceiptId: null });
      });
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
    ]);
    let finishedSummary: string | undefined;
    let finishedUsage: TokenUsage | undefined;
    let yieldedOutcome: RunOutcome | undefined;
    let returnedOutcome: RunOutcome | undefined;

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

      const stream = executor.start(ctx, controller.signal);
      const iter = stream[Symbol.asyncIterator]();
      while (true) {
        const next = await iter.next();
        if (next.done) {
          if (next.value && typeof next.value === "object" && "status" in next.value) {
            returnedOutcome = next.value as RunOutcome;
          }
          break;
        }
        const event = next.value;
        if (event.type === "run.finished") {
          if (event.payload.summary !== undefined) finishedSummary = event.payload.summary;
          if (event.payload.usage) finishedUsage = event.payload.usage;
          if (event.payload.status === "completed") {
            yieldedOutcome = {
              status: "completed",
              summary: finishedSummary,
              usage: finishedUsage,
            };
          } else if (event.payload.status === "waiting" || event.payload.status === "sleeping") {
            yieldedOutcome = { status: "suspended" };
          } else if (event.payload.status === "interrupted") {
            yieldedOutcome = { status: "interrupted" };
          }
          continue;
        }
        if (event.type === "run.failed") {
          const { error, ...rest } = event.payload;
          yieldedOutcome = {
            status: "failed",
            error,
            ...(Object.keys(rest).length > 0 ? { errorDetail: rest } : {}),
          };
          continue;
        }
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
        const outcome = returnedOutcome ?? yieldedOutcome;
        if (outcome?.status === "completed") {
          this.finishRun({
            taskId: task.id,
            runId: run.id,
            status: "completed",
            stepNo: currentStep,
            summary: outcome.summary ?? finishedSummary,
            usage: outcome.usage ?? finishedUsage,
            metrics: outcome.metrics,
          });
        } else if (outcome?.status === "failed") {
          this.finishRun({
            taskId: task.id,
            runId: run.id,
            status: "failed",
            stepNo: currentStep,
            summary: outcome.summary ?? finishedSummary,
            error: outcome.error,
            errorDetail: outcome.errorDetail,
            usage: outcome.usage ?? finishedUsage,
            metrics: outcome.metrics,
          });
        } else if (outcome?.status === "cancelled") {
          this.finishRun({
            taskId: task.id,
            runId: run.id,
            status: "cancelled",
            stepNo: currentStep,
            error: outcome.error ?? "cancelled",
            usage: outcome.usage ?? finishedUsage,
            metrics: outcome.metrics,
          });
        } else if (outcome?.status !== "interrupted") {
          // Suspended or stream ended without an explicit outcome: only confirmed suspensions are valid.
          const latestTask = this.store.getTaskOrThrow(task.id);
          if (latestTask.status === "running") {
            this.finishRun({
              taskId: task.id,
              runId: run.id,
              status: "failed",
              stepNo: currentStep,
              error: "executor_no_outcome",
            });
          } else if (finishedUsage) {
            this.store.db.sqlite
              .prepare(`UPDATE run SET usage_json = COALESCE(?, usage_json) WHERE id = ?`)
              .run(JSON.stringify(finishedUsage), run.id);
          }
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        this.finishRun({
          taskId: task.id,
          runId: run.id,
          status: "failed",
          stepNo: currentStep,
          error: msg,
        });
      }
    } finally {
      this.activeRuns.delete(run.id);
      if (!(controller.signal.aborted && this.store.getTask(task.id)?.status === "running")) {
        const finalTask = this.store.getTaskOrThrow(task.id);
        const finalSessionState = this.store.refreshSessionState(session.id);

        await this.outbox.flush();
        if (finalSessionState === "idle" && isTerminalTaskStatus(finalTask.status)) {
          const nextFollowUp = this.inbox.peekFollowUpForSession(session.id);
          if (nextFollowUp) {
            const text = String((nextFollowUp.payload as { text?: string })?.text ?? "");
            if (text) {
              const latestSession = this.store.getSession(session.id) ?? session;
              this.emit("followup.ready", {
                sessionId: session.id,
                userId: session.userId,
                agentId: latestSession.activeAgentId,
                inboxId: nextFollowUp.id,
                text,
                consume: () => this.store.markInboxStatus([nextFollowUp.id], "consumed"),
              });
            } else {
              this.store.markInboxStatus([nextFollowUp.id], "consumed");
            }
          }
          this.emit("session.idle", session.id);
        }
      }
    }
  }
}
