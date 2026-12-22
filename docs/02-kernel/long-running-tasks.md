# Asynchronous Long-Running Tasks Architecture

> **Scope**: Unified kernel execution model and protocol design for long-running tasks (minutes to hours) across both **Scenario A** (built-in agents calling async MCP tools / sandbox code) and **Scenario B** (external agents over A2A v1.0+, AG-UI, and REST API).  
> **Related Specs**: [State Machine & Recovery](./state-machine-and-recovery.md) · [Always-On Inbox & Outbox](./always-on-inbox-outbox.md) · [Agent Loop & Context](./agent-loop-and-context.md) · [HITL Interactions](./hitl-interactions.md)

---

## 1. Core Principle: Sleep-and-Wake, Never Hold-and-Wait

A personal desktop workbench must run tasks that take tens of minutes or hours—surviving window closes (tray daemon), network hiccups, and process restarts—without pinning concurrency slots, HTTP sockets, or LLM context in memory.

Every long-running task in Nango follows one iron rule:

> **Submit work → Persist external handle → Transition `task` to `sleeping` (or `waiting_interaction`) → Release slot & memory → Wake via deduplicated `inbox` event → Resume in a new `run`.**

Both Scenario A and Scenario B share the **exact same micro-kernel backbone**:
- **Durable WorkItem (`task`)**: Stable primary key across multiple `run` attempts, sleeps, approvals, and restarts.
- **Zero-Memory Suspension**: `wait_for_json` (`sleeping`) for async external completion; `interaction` (`waiting_interaction`) for human approval/input.
- **Deduplicated Wake (`inbox`)**: Push webhooks, background pollers, and local job watchers all emit `NewInboxEvent` with a deterministic `dedupe_key` (`INSERT OR IGNORE`).
- **Unified Task Board & Outbox**: Live progress, cascade cancellation, retry, and transactional `outbox` notifications work identically regardless of whether work runs inside Nango or on a remote agent.

Where the two scenarios **differ** is **where execution control lives**, which determines suspension granularity, security gating, and crash recovery.

---

## 2. Scenario A vs. Scenario B Overview

```mermaid
flowchart TD
    Task["Kernel Task (SQLite: queued / running / sleeping / waiting_interaction)"]
    Task -->|"Scenario A: Built-in Agent"| Builtin["BuiltinExecutor (agent-loop.ts)"]
    Task -->|"Scenario B: External Agent"| Ext["External Executors (A2A / AG-UI / REST)"]

    Builtin -->|"Short tool (<30s)"| SyncTool["Direct await → tool.result"]
    Builtin -->|"Long tool (MCP Task / Async Sandbox)"| ToolSleep["Persist handle in wait_for → sleeping"]

    Ext -->|"A2A / Async REST"| TaskSleep["Persist remoteTaskId/jobId → sleeping"]
    Ext -->|"AG-UI / Sync REST"| StreamRun["Hold active stream → persist run_event"]

    ToolSleep --> Poller["Unified Async Job Poller / Webhook Trigger"]
    TaskSleep --> Poller
    Poller -->|"dedupe_key"| Inbox["Event Inbox (SQLite)"]
    Inbox -->|"Wake sleeping task → queued"| Task
```

| Dimension | Scenario A: Built-in Agent + Async MCP / Sandbox | Scenario B: External Agent (A2A / AG-UI / REST) |
|---|---|---|
| **Executor** | `BuiltinExecutor` (self-controlled AI SDK v7 loop) | `A2aExecutor` / `AguiExecutor` / `RestExecutor` |
| **Control Owner** | Nango owns the reasoning loop and tool orchestration | Remote platform owns reasoning and internal tools |
| **Suspension Granularity** | **Tool-level**: one `tool.call` inside a step suspends | **Task-level**: entire `task` is delegated remotely |
| **Security Gateway** | Every tool call passes 4-layer `SecurityGateway` | Entry auth + outbound redaction (tools run remotely) |
| **Mid-Run Steering** | Native (`prepareStep` drains Steering + `inbox`) | Protocol-dependent (A2A supports follow-up; REST usually not) |
| **HITL Source** | Policy `require_approval` (`auto` mode) or `primitives.ask` | Upstream protocol pause (e.g. A2A `input_required`) |
| **Slot Release Point** | Immediately on async tool handle (`sleeping`) | Immediately on `remoteTaskId` / `jobId` (`sleeping`) |
| **Crash Recovery** | Remote MCP Task resumes polling; local Sandbox reports `interrupted` | With `external_ref`: query `GetTask` / re-attach; without: fail, never blindly replay |

---

## 3. Scenario A: Built-in Agent + Async MCP Tools & Sandbox

### 3.1 Tiered Tool Execution
1. **Short-running tools** (ordinary SQL queries, file ops, fast local scripts): execute synchronously inside `tool.execute()`, persist `tool.result` (externalizing payloads >8 KB to `BlobStore`), and continue the step.
2. **Long-running async tools** (MCP 2026-07-28 `io.modelcontextprotocol/tasks`, long-running Pyodide/container Sandbox data jobs): use **Call-Now / Sleep-Now / Fetch-Later**.

### 3.2 End-to-End Flow

```mermaid
sequenceDiagram
    autonumber
    participant Loop as agent-loop.ts (Run N)
    participant Tool as ToolProvider (MCP Hub / Sandbox)
    participant Kernel as NangoKernel (SQLite)
    participant Poller as Async Job Poller (Trigger)

    Loop->>Kernel: Persist tool.call (before execution)
    Loop->>Tool: invoke(toolName, args)
    Tool-->>Loop: { __asyncPending: true, jobId, provider, pollIntervalMs }
    Loop->>Kernel: waitFor({ eventTypes: ["async_tool.completed"], meta: { toolCallId, jobId, provider } })
    Note over Loop,Kernel: Single SQLite tx: task=sleeping, run=sleeping. Memory & slot released.

    loop Until terminal (survives daemon restart)
        Poller->>Tool: poll(jobId) [MCP tasks/get or sandbox status]
    end
    Tool-->>Poller: { status: "completed", result }
    Poller->>Kernel: submitInboxEvent(eventType="async_tool.completed", dedupeKey="async_tool:<toolCallId>")
    Kernel->>Kernel: Wake task (sleeping → queued) → schedule Run N+1

    Note over Loop,Kernel: Run N+1 starts
    Loop->>Kernel: Reconstruct history + backfill tool.result for toolCallId
    Loop->>Loop: Resume AI SDK streamText → analyze result → finalize task + outbox
```

### 3.3 Async Tool Handle Contract (To Add in P2)
A `ToolProvider` signals asynchronous handoff by returning a structured sentinel:

```ts
export interface AsyncToolPendingHandle {
  readonly __asyncPending: true;
  readonly provider: string; // e.g. "mcp:analytics" | "sandbox:local"
  readonly jobId: string;
  readonly pollIntervalMs?: number;
  readonly timeoutAt?: string;
  readonly summary?: string;
}
```

When `agent-loop.ts` detects `__asyncPending === true`:
- It does **not** write a final `tool.result` yet.
- It calls `ctx.primitives.waitFor(...)` storing `{ toolCallId, toolName, provider, jobId, pollIntervalMs }` in `task.wait_for_json`, transitioning `task` and `run` to `sleeping` atomically.
- When woken by `async_tool.completed`, the resumed `run` backfills the real `tool.result` (with `BlobStore` / Parquet handle externalization for large outputs) so the `tool-call` / `tool-result` pair remains strictly balanced for all LLM APIs.

### 3.4 Crash Recovery Semantics (Remote vs. Local)
- **Remote MCP Task**: The remote server keeps executing across a Nango crash/restart. Because the task is already `sleeping` in SQLite, `boot()` simply restarts the poller, which picks up `wait_for_json` and retrieves the final result seamlessly.
- **Local Sandbox Job**: A hard `SIGKILL` of Nango also terminates local child processes. On restart, the sandbox poller sees the local job PID no longer exists, emits `async_tool.completed` with `INTERRUPTED_TOOL_RESULT` (`isError: true`), and lets the agent or user decide whether to rerun—**never blindly replaying side effects**.

---

## 4. Scenario B: External Agents (A2A v1.0+ / AG-UI / REST API)

External agents are integrated via the unified `Executor` extension point (`packages/shared/src/extensions.ts`). All upstream protocol frames are normalized into `CanonicalEvent` (preserving `raw`).

### 4.1 Protocol Capability Matrix

| Protocol | Native Long-Running Support | Wake Mechanism | HITL Support | Crash Recovery |
|---|---|---|---|---|
| **A2A v1.0+** | First-class (`Task` lifecycle + `working`) | **Push Webhook (primary) + `GetTask` Poller (fallback)** | Native (`input_required` → `interaction`) | Re-attach via persisted `remoteTaskId` (`Executor.resume`) |
| **REST (Async)** | Explicit (`POST /jobs` + `GET /jobs/:id`) | **Poller + optional Webhook** | Custom status mapping (if supported) | Re-attach via persisted `jobId` |
| **REST (Sync)** | Single blocking HTTP request | None (stays `running` with long timeout) | None | Mark `failed(process_crashed)`; never blind-replay |
| **AG-UI** | Single SSE stream (online long stream) | None (stays `running` during SSE) | Stream interrupt → `interaction` | Mark `failed(process_crashed)` unless backend supports status lookup |

### 4.2 A2A v1.0+ Full Lifecycle Flow

```mermaid
sequenceDiagram
    autonumber
    participant Kernel as NangoKernel
    participant A2A as A2aExecutor
    participant Remote as Remote A2A Agent
    participant Poller as Webhook / GetTask Poller

    Kernel->>A2A: start(ctx, signal)
    A2A->>Remote: SendStreamingMessage / SendMessage
    Remote-->>A2A: remoteTaskId + working/streaming events
    A2A->>Kernel: Persist external_ref { kind: "a2a", remoteTaskId } + run_events

    alt Remote enters long-running background work
        A2A->>Kernel: waitFor({ eventTypes: ["a2a.task.updated"], meta: { remoteTaskId } })
        Note over Kernel: task=sleeping, slot & socket released
        Poller->>Remote: GetTask(remoteTaskId) [or receive signed Push Webhook]
        Remote-->>Poller: status=input_required | completed | failed
        Poller->>Kernel: submitInboxEvent(dedupeKey="a2a:<remoteTaskId>:<stateVersion>")
        Kernel->>A2A: Schedule resumed Run
    end

    alt Remote requires human input (input_required)
        A2A->>Kernel: primitives.ask({ kind: "question" | "form", payload })
        Note over Kernel: task=waiting_interaction, zero memory held
        Note over Kernel: User resolves hours later or after restart
        Kernel->>A2A: Schedule resumed Run with ctx.resumeInteractions
        A2A->>Remote: SendMessage(remoteTaskId, decision)
    end

    Remote-->>A2A: Final artifacts & completed state
    A2A->>Kernel: commitStepCheckpoint(taskStatus="completed", outbox=[desktop])
```

### 4.3 Desktop Reality: Dual-Path Wake (Push + Poller)
A local desktop app usually sits behind NAT or a corporate firewall where remote A2A/REST servers cannot reach a local webhook URL. Therefore:
- **Push Notifications** (signed webhook on `RuntimeGateway`) are used when the remote service can reach the host (e.g., same LAN/VPN).
- **Background `GetTask` / `GET /jobs/:id` Polling** is the mandatory default fallback.
- Both paths enqueue into `inbox` with the same deterministic `dedupe_key` (e.g., `a2a:<remoteTaskId>:<state>:<seq>`), guaranteeing **exactly-once** wakeup even when both fire.

### 4.4 Cancellation & Safe Restart
- **Cancel**: `kernel.cancelTask(taskId)` triggers `executor.cancel(runId)`, which calls A2A `CancelTask(remoteTaskId)` (or REST `DELETE /jobs/:id`, or aborts the AG-UI SSE stream).
- **Crash Restart**: Never re-send the initial `SendMessage` / `POST /jobs` after a crash (which could duplicate external mutations). Instead, if `run` persisted an `external_ref`, `recoverOnBoot()` delegates to `executor.resume(run)` to query remote status and either re-attach, move to `sleeping`, or finalize.

---

## 5. Unified Async Job Poller (`Trigger` Extension)

Rather than building separate background loops for MCP Tasks, A2A `GetTask`, Async REST, and Sandbox jobs, Nango runs **one lightweight `AsyncJobPoller` (`Trigger`)** in `packages/runtime`:

1. On `kernel.boot()`, scans `store.listTasks({ status: "sleeping" })` whose `waitFor.meta` contains an async job handle (`jobId` or `remoteTaskId`).
2. Schedules per-job polling with bounded exponential/capped backoff (respecting `pollIntervalMs` and `waitFor.timeoutAt`).
3. Dispatches each poll to a registered handler by `provider` / `executorKind`:
   - `mcp:*` → `McpHubToolProvider.pollTask(jobId)`
   - `a2a` → `A2aExecutor.pollTask(remoteTaskId)`
   - `rest` → `RestExecutor.pollJob(jobId)`
   - `sandbox:*` → `SandboxProvider.pollJob(jobId)`
4. On terminal or `input_required` transition, emits a deduplicated `NewInboxEvent` via `kernel.submitInboxEvent()`.

---

## 6. Follow-Up Implementation Checklist (P2–P3)

The hardened micro-kernel already provides **~85% of the required foundation** (`sleeping`, `wait_for`, `inbox` deduplication, `interaction`, `outbox` retries, `task.executorKind`, `task.input`, `recoverOnBoot`). The remaining work is small, isolated, and strictly additive:

### Phase 2A — Kernel & Loop Hooks (Small, High-Leverage)
1. **Persist `external_ref_json` on `run`** (`packages/kernel/src/db/schema.ts`, `store.ts`):
   - Store `{ kind, remoteTaskId, endpoint?, cursor? }` as soon as an external executor obtains a remote handle.
2. **Wire `Executor.resume()` in `recoverOnBoot()` / `NangoKernel.boot()`** (`packages/kernel/src/recovery.ts`, `kernel.ts`):
   - When a residual `running` run has `external_ref`, let the registered executor attempt `resume(run)` (query remote status / transition to `sleeping`) before falling back to `failed(process_crashed)`.
3. **Add `AsyncToolPendingHandle` handling in `agent-loop.ts`** (`packages/shared/src/extensions.ts`, `packages/runtime/src/agent-loop.ts`):
   - Detect `__asyncPending` return from `tool.execute()`, suspend via `waitFor`, and backfill `tool.result` when woken by `async_tool.completed`.
4. **Implement unified `AsyncJobPoller` Trigger** (`packages/runtime/src/triggers/async-poller.ts`):
   - Scan `sleeping` tasks on boot, poll registered async handlers, and emit deduplicated `inbox` wake events.

### Phase 2B — Protocol & Domain Implementations
5. **MCP 2026-07-28 Tasks support** (`packages/domains/mcp-hub`):
   - Detect task-capable MCP tools, return `AsyncToolPendingHandle`, implement `pollTask()` (`tasks/get` + `tasks/result`) and `cancelTask()`.
6. **External Executors** (`packages/domains/executors`):
   - `A2aExecutor` (`@a2a-js/sdk`): two-phase AgentCard discovery, streaming SSE, `sleeping` + `GetTask` / Push Webhook endpoint in `RuntimeGateway`, `input_required` → `interaction`, `CancelTask`, and `resume()`.
   - `RestExecutor`: sync mode + async `POST /jobs` / `GET /jobs/:id` mode.
   - `AguiExecutor`: SSE normalization to `CanonicalEvent` + `raw` with stream abort cancellation.

### Phase 3 — Sandbox Async Execution & UI
7. **Async Sandbox Jobs** (`packages/domains/sandbox`):
   - Support sync fast path for short scripts and async job handle for long Pyodide/container data analysis runs, with dead-PID crash detection.
8. **Task Board UI** (`packages/ui`):
   - Display `sleeping` (with remote/tool job status & elapsed time), `waiting_interaction` (inline resolve cards), cancel (cascading remote `CancelTask`), and retry actions.

### Verification Gate (Required Tests)
- **Scenario A test**: Built-in agent calls mock async MCP tool → task enters `sleeping` → real process restart (`SIGKILL` / reboot) → poller resumes from SQLite → `async_tool.completed` wakes agent → balanced `tool.result` backfilled → task completes and notifies `outbox`.
- **Scenario A local-sandbox crash test**: Local async sandbox job killed with Nango → reboot detects dead job → backfills `INTERRUPTED_TOOL_RESULT` without blind replay.
- **Scenario B A2A test**: A2A task receives `remoteTaskId` → sleeps → hits `input_required` → survives restart → user resolves interaction → completes via `GetTask` / webhook deduplication (exact-once wake) → cancel forwards `CancelTask`.
