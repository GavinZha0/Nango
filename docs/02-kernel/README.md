# Nango Micro-Kernel Developer Guide

> **Audience**: Engineers working on P1–P4 runtime, protocols, domains, and UI integration  
> **Scope**: Current effective contracts and implementation across `packages/shared`, `packages/kernel`, and `packages/runtime`  
> **Deep-Dive Specs**: [State Machine & Recovery](./state-machine-and-recovery.md) · [Orchestration](./orchestration.md) · [Always-On Inbox & Outbox](./always-on-inbox-outbox.md) · [Agent Loop & Context](./agent-loop-and-context.md) · [HITL Interactions](./hitl-interactions.md) · [Long-Running Tasks](./long-running-tasks.md)

---

## 1. Architecture & Module Boundaries

Nango is built around a **minimal pure-TypeScript micro-kernel**, a **self-controlled Vercel AI SDK v7 runtime**, and **8 first-class extension points** supporting both a local-first desktop workbench and an equal-rights small-team shared Linux server (`session.user_id` isolation, zero RBAC).

### 1.1 Strict One-Way Dependencies

```mermaid
flowchart TD
    UI["packages/ui (apps/desktop planned)"] --> Shared["packages/shared (Contracts / Events / 8 Extension Points)"]
    Domains["packages/domains/* (MCP Hub / Executors / DataSource / Local FS / Sandbox / SSH)"] --> Kernel
    Domains --> Shared
    Runtime["packages/runtime (AI SDK v7 Loop / Strategies / Compaction / Steering)"] --> Kernel["packages/kernel (Pure-TS Micro-Kernel, Zero 3rd-Party Runtime Deps)"]
    Runtime --> Shared
    Kernel --> Shared
```

### 1.2 Package & Module Map

| Package / Path | Responsibility | Boundary Rule |
|---|---|---|
| `packages/shared/src/` | `CanonicalEvent`, kernel record contracts, `NangoError`, Web-Crypto `createId`, 8 extension point interfaces | Browser + Node compatible; never import Node-only built-ins |
| `packages/kernel/src/db/` | `client.ts` (`node:sqlite` WAL + `PRAGMA user_version` migrations), `schema.ts` (7 core tables + `mcp_tool_history`, `schedule_state`, and FTS5 `session_message_fts` in a single v1 baseline schema; row mappers), `lock.ts` (exclusive single-daemon `daemon.lock` + `daemon.json` owner info), `blobs.ts` (atomic content-addressed externalization; >8 KB `tool.result` results) | **Zero third-party runtime dependencies** (`node:*` + `@nango/shared` only) |
| `packages/kernel/src/store.ts` | Atomic CRUD across all tables, single-transaction `commitStepCheckpoint()`, session message FTS search, Markdown export | SQLite is the single source of truth for all runtime state |
| `packages/kernel/src/kernel.ts` | `NangoKernel` facade: `boot`/`shutdown`, task submission, interaction resolution, cancel/retry, task board queries | Zero LLM provider, UI, Electron, or external protocol logic |
| `packages/kernel/src/scheduler.ts` | `LaneScheduler`: strict per-session FIFO lanes + round-robin fairness + global & per-user (`maxConcurrentRunsPerUser`) concurrency caps | Pure in-process scheduling, no I/O |
| `packages/kernel/src/inbox-outbox.ts` | `InboxManager` (dedupe, `wait_for` wake, `join_all` single-wake, `formatInboxAsData`) & `OutboxDispatcher` (exponential backoff) | All inbox payloads are framed as untrusted data |
| `packages/kernel/src/primitives.ts` | 7 orthogonal primitives (`spawn`, `join`, `send`, `handoff`, `waitFor`, `updatePlan`, `ask`) | Multi-agent paradigms compose primitives without modifying the kernel; spawned child sessions inherit parent `userId` |
| `packages/kernel/src/security.ts` | `SecurityGateway`: 4-layer Local Capability Security (grants, symlink-safe path jail, blocked/write-protected paths, sensitive-token `run_cmd` deny, pluggable hard/policy guards, policy rules, unattended write approval). Host `run_cmd` enablement is gated by `host.shell.enabled` in runtime config | Unattended writes can never be bypassed by `allow` rules |
| `packages/kernel/src/recovery.ts` | `recoverOnBoot()` and `markGracefulShutdown()` | Never blindly replay side-effectful tool calls after a crash |
| `packages/runtime/src/harness/` | `agent-loop.ts` (AI SDK v7 loop, RW tool barrier, `maxSteps` summary, `maxConsecutiveToolErrors`), `strategies.ts` (`react`, `supervisor`, `plan_execute`), `compaction.ts` (2-tier compaction), `builtin-executor.ts` | Depends on `kernel`, `ai`, and `zod`; owns LLM interaction |

---

## 2. Core Design Principles

The kernel synthesizes proven patterns from **Holon** (durable WorkItem, `wait_for` sleep, untrusted Inbox), **OpenClaw** (single-process daemon, per-session Lane Queue), and **`pi-agent-core`** (Steering / Follow-up dual queue), governed by the invariants below (binding decisions and rationale: [ADR-0006](../adr/0006-execution-contracts-and-approval-policy.md)):

1. **Single Execution Backbone**: Interactive chat, background delegation, long-running sleeps, scheduled jobs, and async job polling (heartbeat and external webhooks planned) all flow through one pipeline: `Inbox → Scheduler → Task/Run → Executor → SecurityGateway → Step Checkpoint → Outbox`.
2. **SQLite as Single Source of Truth**: Critical execution and resume state (including resolved HITL decisions) is read directly from SQLite rather than held only in memory, guaranteeing restart safety.
3. **Zero Always-On Prompt Tax & Injection Fence**: Ordinary turns carry no inbox system prompt overhead. Only when unread inbox items exist does the runtime synthesize a `read_inbox` tool call/result wrapped by `formatInboxAsData()` as **untrusted external data**, never injected into `system` or `user` instructions. The only exception is user-authored steering (`steering.message`), which is appended as a plain user message.
4. **Zero-Memory Persisted HITL**: Approvals, questions, forms, and plan confirmations commit atomically to `interaction` and immediately terminate the active `run`, releasing all streams, promises, and memory until the user responds (even hours later or after a full restart).
5. **Headless Testability**: Concurrency, suspension, real child-process `SIGKILL` recovery, single-wake fan-out, and security enforcement are verified headlessly in Vitest (~1s) with no Electron, UI, or live LLM required.
6. **One Writer per Durable Fact**: The kernel alone commits task/run transitions (`finishRun`, atomic claim); executors report outcomes. In-memory scheduling and delivery follow the commit, never precede it.
7. **Results Go to Their Exact Consumer**: Join groups, wake receipts and interaction decisions are bound to one task; nothing is routed by "latest unread item in the session".
8. **An Unread Message Is Not Permission to Spend Tokens**: Notifications, idle boards and duplicated inputs never start a model turn; proactive work is an explicit, capped, opt-in rule.
9. **A Completed Report Is Not a Successful Verdict**: Execution status, domain verdict and supporting evidence stay separate, so a finished report can honestly contain failed members or steps.
10. **An Approval Decides One Call**: A human decision authorizes a concrete pending call (re-checked against Layer 1 after the wait); it is never a session-wide boolean, and an unknown external effect is surfaced for decision instead of replayed.

---

## 3. End-to-End Runtime Flows

### 3.1 Core Data Flow

```mermaid
flowchart LR
    In["User / Schedule / Async Poller"] --> Inbox["Inbox (dedupe_key UNIQUE)"]
    Inbox --> Sched["LaneScheduler (Session FIFO + Global Cap)"]
    Sched --> Kernel["NangoKernel.executeTask()"]
    Kernel --> Exec["Executor (Builtin / A2A / AG-UI / REST / CLI)"]
    Exec --> Sec["SecurityGateway (4-Layer Check)"]
    Sec --> Tool["ToolProvider / Built-in Tools"]
    Exec --> Ckpt["commitStepCheckpoint (SQLite WAL Single Tx)"]
    Ckpt --> Blobs["BlobStore (>8KB tool.result Externalization)"]
    Ckpt --> Outbox["OutboxDispatcher (Retry Delivery)"]
    Ckpt --> WS["EventEmitter → WebSocket Push to UI"]
```

### 3.2 Task State Machine & Recovery Semantics

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running : "LaneScheduler acquires lane + slot"
    running --> waiting_interaction : "Tool approval / ask / plan_confirm"
    running --> sleeping : "waitFor(event | timeout)"
    waiting_interaction --> queued : "resolveInteraction() atomic tx"
    waiting_interaction --> failed : "Boot heal: no pending + nothing to apply"
    sleeping --> queued : "Matched Inbox event / checkTimeouts()"
    running --> completed : "Goal finished"
    running --> failed : "Fatal error / SIGKILL crash"
    running --> cancelled : "cancelTask (cascades children & pending interactions)"
    waiting_interaction --> cancelled : "cancelTask"
    sleeping --> cancelled : "cancelTask"
    failed --> queued : "retryTask()"
    cancelled --> queued : "retryTask()"
    completed --> [*]
    cancelled --> [*]
```

- **Graceful Shutdown (`kernel.shutdown()`)**: Aborts active runs via `AbortSignal` → `scheduler.drain()` awaits step-boundary exit → `markGracefulShutdown()` marks active runs `interrupted` and resets tasks to `queued` (runs with a poll-able external ref instead go to `sleeping`; runs with an unmatched `tool.call` are backfilled with `INTERRUPTED_TOOL_RESULT` and their task fails with `interrupted_unknown_effect` instead of resuming) → next `kernel.boot()` automatically reschedules all `queued` tasks for seamless resume.
- **Hard Crash (`SIGKILL` / Power Loss)**:
  1. `runAgentLoop` persists `tool.call` **before** `tool.execute()` begins.
  2. On restart, `recoverOnBoot()` runs `PRAGMA quick_check`, scans residual `running` runs, backfills every unmatched `tool.call` with `INTERRUPTED_TOOL_RESULT`, marks runs `crashed` and tasks `failed(process_crashed)` (via the kernel's atomic `finishRun`, which also commits parent delivery and deduped outbox rows), reconciles sleeping parents whose children already finished, and lets the user or Supervisor decide whether to call `retryTask()`. Runs with a poll-able external ref (`remoteTaskId` + `pollEventType`) are moved to `sleeping` instead.
  3. `waiting_interaction` tasks with `pending` interactions are preserved; expired interactions are marked `expired`, and `waiting_interaction` tasks left with nothing pending are healed to `queued` (unapplied decisions) or `failed(interaction_expired)`.

### 3.3 Persisted HITL Approval & Resume Flow

1. `SecurityGateway` returns `require_approval` → AI SDK v7 `toolApproval` halts execution and emits `tool-approval-request`.
2. `runAgentLoop` atomically commits `interaction(status='pending', toolCallId, payload={toolName, args})`, `outbox(channel='desktop')`, `run(status='waiting')`, and `task(status='waiting_interaction')`, then releases all runtime memory.
3. User calls `kernel.resolveInteraction(id, { approved }, userId)` → atomically checks ownership, updates `interaction` to `resolved` (the decision is delivered only through `ctx.resumeInteractions`, never through the session inbox), and — once no `pending` interactions remain for the task — sets it back to `queued` and schedules a new `run`.
4. The resumed `run` loads all unapplied resolved interactions directly from SQLite (`store.getUnappliedResolvedInteractions(task.id)`):
   - If approved: executes the target tool directly with its **frozen original `args`** and persists `tool.result`;
   - If denied: persists a `{ status: "denied" }` `tool.result`;
   - Continues `streamText` with balanced `tool-call` / `tool-result` message history compatible with all real LLM APIs.

---

## 4. Implemented Capabilities Summary

| Area | Implemented Features | Key Properties |
|---|---|---|
| **Persistence & Migrations** | 7 core SQLite WAL tables + `mcp_tool_history`, `schedule_state`, FTS5 trigram `session_message_fts` (single v1 baseline), `PRAGMA user_version` transactional migrations with fail-fast on newer schemas, exclusive data-dir lock, atomic `BlobStore`, session Markdown export & full-text search | Zero ORM deps, single-tx ACID checkpoints, `allowExtension: true` reserved for `sqlite-vec` |
| **Scheduling & Lifecycle** | `LaneScheduler` (per-session FIFO + round-robin + global/per-user caps, default 4/4), cascade cancel, retry, `getTaskBoard()` | Prevents same-session transcript corruption while parallelizing independent subtasks |
| **Orchestration** | 7 orthogonal primitives (+ `spawnBatch`) + built-in strategies `react` (complete), `supervisor` / `plan_execute` (implemented; no auto re-plan; no `router`) | Kernel-issued `joinGroupId` via `spawnBatch(waitForJoin)`, exact-once `join_all` wake; true runtime `handoff` mutating `session.activeAgentId` |
| **Always-On Queues** | Deduplicated `InboxManager`, `wait_for` event/timeout wake, transactional `OutboxDispatcher` with backoff | Zero prompt tax when idle, untrusted-data framing, notifications committed with state transitions |
| **Agent Loop & Context** | Self-controlled AI SDK v7 `runAgentLoop`, mid-run steering and follow-up via inbox sources (`steering` / `followup`), 2-tier `compactMessages` | Fully owned loop, accurate per-step usage accumulation, tool-boundary-safe compaction |
| **Security Gateway** | 4-layer `SecurityGateway` (capability grants, symlink-safe path jail, registered hard/policy guards, regex policy rules, unattended write approval) | Broad `allow` rules cannot bypass unattended write approval; Windows case-insensitive path safe |

---

## 5. Extension Guide (8 First-Class Extension Points)

All higher-level features plug into contracts exported by `@nango/shared` **without modifying `packages/kernel`**.

### 5.1 Extension Points Overview

| # | Interface | Registration / Integration Point | Planned Implementations (P1–P4) |
|---|---|---|---|
| 1 | `Executor` | `kernel.registerExecutor(exec)` | `builtin`, `a2a`, `agui`, `rest`, `cli`, `codeflow` (done); `acp` (planned) |
| 2 | `OrchestrationStrategy` | `builtinExecutor.registerStrategy(s)` | `react`, `supervisor`, `plan_execute` (done); custom debate/review (planned) |
| 3 | `ToolProvider` | Runtime tool registry (gated by `SecurityGateway`) | MCP Hub, Skills, KB, DataSource/DuckDB, SSH, Sandbox, Local FS |
| 4 | `Trigger` | Runtime daemon → `kernel.submitInboxEvent()` / `kernel.submitTask()` | `ScheduleTrigger` (cron-free schedules) and `AsyncJobPoller` (done); Heartbeat, File Watcher, Webhook, Git CI (planned) |
| 5 | `DeliveryChannel` | `kernel.registerDeliveryChannel(ch)` | `desktop` (done: the gateway pushes outbox rows over WS to the owning user and tracks `read_at` via `/api/notifications`); `slack`, `teams`, `email`, `webhook` (planned) |
| 6 | `OutcomeRenderer` | `packages/ui` renderer registry | A2UI v1.0 (`@a2ui/react` + ECharts/Plotly custom components), HTML/MCP Apps sandbox iframe, image, table, slides, Diff/Terminal |
| 7 | `UIAutomationDriver` | Unified test runner driver registry | Playwright library worker pool (default), Midscene, Stagehand |
| 8 | `ArtifactStorage` & `SharePublisher` | Artifact persistence & LAN read-only sharing | `local-fs` + `lan-http` (done), `s3`/MinIO storage (P4) |

### 5.2 Minimal Integration Examples

#### 1. Adding an External `Executor`

```ts
import type { CanonicalEvent, Executor, RunContext } from "@nango/shared";

export class MyExternalExecutor implements Executor {
  readonly kind = "a2a";

  async *start(ctx: RunContext, signal: AbortSignal): AsyncIterable<CanonicalEvent> {
    // 1. Call upstream protocol (SSE / HTTP / subprocess) and normalize frames to CanonicalEvent (preserving raw).
    // 2. Yield events; the kernel persists text/reasoning/tool messages (persist remote handles via ctx.setExternalRef).
    // 3. Map upstream input_required pauses directly to ctx.primitives.ask(...).
    yield {
      type: "text.message",
      runId: ctx.run.id,
      taskId: ctx.task.id,
      sessionId: ctx.sessionId,
      stepNo: 1,
      seq: 1,
      timestamp: new Date().toISOString(),
      payload: { role: "assistant", text: "Completed by external agent" },
    };
  }

  async cancel(runId: string): Promise<void> {
    // Forward CancelTask or terminate subprocess.
  }
}

kernel.registerExecutor(new MyExternalExecutor());
```

#### 2. Adding a Custom `OrchestrationStrategy`

```ts
import type { OrchestrationStrategy } from "@nango/shared";

export const reviewLoopStrategy: OrchestrationStrategy = {
  id: "review_loop",
  async execute(ctx, signal) {
    const draft = await ctx.primitives.spawn({
      title: "Draft solution",
      goal: ctx.task.goal,
      agentId: "coder",
      joinGroupId: `rev_${ctx.task.id}`,
      deliveryMode: "join_all",
    });
    await ctx.primitives.updatePlan([{ id: "p1", title: draft.title, status: "running", taskId: draft.id }]);
    await ctx.primitives.waitFor({ eventTypes: ["join_group.completed"] });
    return { status: "sleeping" };
  },
};

builtinExecutor.registerStrategy(reviewLoopStrategy);
```

#### 3. Adding a `DeliveryChannel` & Emitting a `Trigger` Event

```ts
// Outbound notification channel (throwing triggers exponential retry backoff in OutboxDispatcher)
kernel.registerDeliveryChannel({
  id: "desktop",
  async send(item) {
    showOsNotification(item.payload);
  },
});

// Inbound trigger event (dedupeKey prevents duplicate delivery; wakes matching sleeping tasks)
kernel.submitInboxEvent({
  sessionId: "ses_xxx",
  source: "cron",
  eventType: "daily.report",
  dedupeKey: "daily_report:2026-12-20",
  payload: { scheduleId: "sch_1" },
});
```

#### 4. Configuring `SecurityGateway` Policies

```ts
kernel.security.setGrant({
  agentId: "analyst",
  allowedTools: ["query_db", "write_report"],
  allowWrites: false,
});
kernel.security.addRule({
  toolPattern: /^ssh_exec$/,
  action: "require_approval",
  reason: "SSH execution requires explicit confirmation",
});
```

---

## 6. Schema Migrations & Local Verification

- **Schema Evolution**: `MIGRATIONS` in [packages/kernel/src/db/schema.ts](../../packages/kernel/src/db/schema.ts) currently holds a single v1 baseline. Append `{ version: N, sql: "..." }` for later changes and never mutate shipped entries; `openKernelDb()` applies pending versions transactionally on boot and refuses a database whose `user_version` is newer than the code.
- **Verification Commands**:
  - `pnpm typecheck` — workspace-wide TypeScript 7.1 strict typecheck;
  - `pnpm test:unit` — headless kernel unit tests (migrations, BlobStore, scheduler, inbox/outbox, primitives, security, recovery);
  - `pnpm test:integration` — real child-process `SIGKILL` crash recovery and full orchestration integration suite;
  - `pnpm smoke:llm` — optional live LLM smoke test (`tests/smoke/llm-loop.smoke.ts`; `NANGO_LLM_API_KEY`, `NANGO_LLM_BASE_URL`, `NANGO_LLM_MODEL`).
