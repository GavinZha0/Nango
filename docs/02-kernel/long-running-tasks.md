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
- **Deduplicated Wake (`inbox`)**: The background `AsyncJobPoller` (and, planned, push webhooks and local job watchers) emit `NewInboxEvent` with a deterministic `dedupe_key` (`INSERT OR IGNORE`).
- **Unified Task Board & Outbox**: Live progress, cascade cancellation, retry, and transactional `outbox` notifications work identically regardless of whether work runs inside Nango or on a remote agent.

Where the two scenarios **differ** is **where execution control lives**, which determines suspension granularity, security gating, and crash recovery.

> **Status**: Scenario B is implemented for A2A (sleep on `working`, poller wake, recovery to `sleeping`). Scenario A async tools (`AsyncToolPendingHandle`), async REST jobs, async sandbox jobs, push webhooks, and `Executor.resume()` are planned; today built-in tools run synchronously.

---

## 2. Scenario A vs. Scenario B Overview

```mermaid
flowchart TD
    Task["Kernel Task (SQLite: queued / running / sleeping / waiting_interaction)"]
    Task -->|"Scenario A: Built-in Agent"| Builtin["BuiltinExecutor (agent-loop.ts)"]
    Task -->|"Scenario B: External Agent"| Ext["External Executors (A2A / AG-UI / REST)"]

    Builtin -->|"Short tool (<30s)"| SyncTool["Direct await → tool.result"]
    Builtin -->|"Planned: Long tool (MCP Task / Async Sandbox)"| ToolSleep["Persist handle in wait_for → sleeping"]

    Ext -->|"A2A (Async REST planned)"| TaskSleep["Persist remoteTaskId/jobId → sleeping"]
    Ext -->|"AG-UI / REST / CLI"| StreamRun["Hold active stream → persist run_event"]

    ToolSleep --> Poller["Unified AsyncJobPoller (Webhook Trigger planned)"]
    TaskSleep --> Poller
    Poller -->|"dedupe_key"| Inbox["Event Inbox (SQLite)"]
    Inbox -->|"Wake sleeping task → queued"| Task
```

| Dimension | Scenario A: Built-in Agent + Async MCP / Sandbox | Scenario B: External Agent (A2A / AG-UI / REST) |
|---|---|---|
| **Executor** | `BuiltinExecutor` (self-controlled AI SDK v7 loop) | `A2aExecutor` / `AguiExecutor` / `RestExecutor` / `CliExecutor` |
| **Control Owner** | Nango owns the reasoning loop and tool orchestration | Remote platform owns reasoning and internal tools |
| **Suspension Granularity** | **Tool-level**: one `tool.call` inside a step suspends | **Task-level**: entire `task` is delegated remotely |
| **Security Gateway** | Every tool call passes 4-layer `SecurityGateway` | Entry auth + outbound redaction (tools run remotely) |
| **Mid-Run Steering** | Native (`prepareStep` drains `steering`-source inbox items) | Protocol-dependent (A2A supports follow-up; REST usually not) |
| **HITL Source** | Policy `require_approval` (`auto` mode) or `primitives.ask` | Upstream protocol pause (A2A `input-required` / `auth-required` → `question`) |
| **Slot Release Point** | Planned: immediately on async tool handle (`sleeping`) | A2A: when the stream closes while the remote task is still `working`/`submitted` (`sleeping`) |
| **Crash Recovery** | Unmatched `tool.call` backfilled with `INTERRUPTED_TOOL_RESULT`, task `failed` (`process_crashed`; `interrupted_unknown_effect` on graceful shutdown) (async MCP/Sandbox recovery planned) | With poll-able `external_ref` (`remoteTaskId` + `pollEventType`): moved to `sleeping` and re-polled; without: fail, never blindly replay |

---

## 3. Scenario A: Built-in Agent + Async MCP Tools & Sandbox

> **Planned**: everything in this section except the synchronous short-tool path. MCP Tasks are currently exercised only through `McpInspector` (`/api/mcp/servers/:id/tasks*`).

### 3.1 Tiered Tool Execution
1. **Short-running tools** (ordinary SQL queries, file ops, fast local scripts): execute synchronously inside `tool.execute()`, persist `tool.result` (externalizing results >8 KB to `BlobStore`), and continue the step.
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

### 3.3 Async Tool Handle Contract (Planned, P2)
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

Current implementation: A2A uses the `tasks/get` poller only (push webhook planned) and recovery re-sleeps via `pollEventType` (no `Executor.resume`); REST runs synchronous streams only (async jobs planned); AG-UI has no interrupt → `interaction` mapping yet (planned).

| Protocol | Native Long-Running Support | Wake Mechanism | HITL Support | Crash Recovery |
|---|---|---|---|---|
| **A2A v1.0+** | First-class (`Task` lifecycle + `working`) | **`tasks/get` Poller** (Push Webhook planned) | Native (`input-required` → `interaction`) | Re-sleep via persisted `remoteTaskId` + `pollEventType` (`Executor.resume` planned) |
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
    participant Poller as AsyncJobPoller (Webhook planned)

    Kernel->>A2A: start(ctx, signal)
    A2A->>Remote: message/stream / message/send (JSON-RPC)
    Remote-->>A2A: remoteTaskId + working/streaming events
    A2A->>Kernel: Persist external_ref { kind: "a2a", remoteTaskId } + run_events

    alt Remote enters long-running background work
        A2A->>Kernel: waitFor({ eventTypes: ["a2a.task.updated"], meta: { remoteTaskId } })
        Note over Kernel: task=sleeping, slot & socket released
        Poller->>Remote: tasks/get(remoteTaskId) [signed Push Webhook planned]
        Remote-->>Poller: status=input_required | completed | failed
        Poller->>Kernel: submitInboxEvent(dedupeKey="a2a:<remoteTaskId>:a<attempt>:<state>")
        Kernel->>A2A: Schedule resumed Run
    end

    alt Remote requires human input (input_required)
        A2A->>Kernel: primitives.ask({ kind: "question" | "form", payload })
        Note over Kernel: task=waiting_interaction, zero memory held
        Note over Kernel: User resolves hours later or after restart
        Kernel->>A2A: Schedule resumed Run with ctx.resumeInteractions
        A2A->>Remote: message/send (taskId=remoteTaskId, answer text)
    end

    Remote-->>A2A: Final artifacts & completed state
    A2A->>Kernel: commitStepCheckpoint(taskStatus="completed", outbox=[desktop])
```

### 4.3 Desktop Reality: Dual-Path Wake (Push Planned + Poller)
A local desktop app usually sits behind NAT or a corporate firewall where remote A2A/REST servers cannot reach a local webhook URL. Therefore:
- Planned: **Push Notifications** (signed webhook on `RuntimeGateway`) used when the remote service can reach the host (e.g., same LAN/VPN).
- **Background A2A `tasks/get` polling** is the implemented default (REST `GET /jobs/:id` polling planned).
- Both paths enqueue into `inbox` with the same deterministic `dedupe_key` (`<kind>:<jobId>:a<attempt>:<state>`, e.g. `a2a:<remoteTaskId>:a1:completed`), guaranteeing **exactly-once** wakeup per run attempt even when both fire.

### 4.4 Cancellation & Safe Restart
- **Cancel**: `kernel.cancelTask(taskId)` aborts active runs and calls `executor.cancel(runId, externalRef)` (also for sleeping runs, using the last persisted ref), which sends A2A `tasks/cancel(remoteTaskId)` or aborts the AG-UI / REST stream / CLI process tree (REST `DELETE /jobs/:id` planned).
- **Crash Restart**: Never re-send the initial `message/send` / `POST /jobs` after a crash (which could duplicate external mutations). Instead, if the `run` persisted a poll-able `external_ref` (`remoteTaskId` + `pollEventType`), `recoverOnBoot()` moves run and task to `sleeping` with a 30-minute `timeoutAt`, and `AsyncJobPoller` re-polls the remote status. Without one, the task is failed. Planned: `executor.resume(run)` for richer re-attach.

---

## 5. Unified Async Job Poller (`Trigger` Extension)

Rather than building separate background loops for MCP Tasks, A2A `tasks/get`, Async REST, and Sandbox jobs, Nango runs **one lightweight `AsyncJobPoller`** (`packages/runtime/src/triggers/async-poller.ts`):

1. Every tick (default 1 s), scans `sleeping` tasks whose `waitFor.meta.kind` has a registered handler (with a `remoteTaskId` / `jobId`).
2. Polls each job with doubling backoff (1 s → 10 s cap), a 15 s per-poll timeout, and at most 5 concurrent polls.
3. Dispatches each poll to a registered handler by `kind`. The dev server registers only `a2a` → `A2aExecutor.pollTask(remoteTaskId)`. Planned handlers: `mcp:*`, `rest`, `sandbox:*`.
4. On any non-`running` outcome (`completed`, `failed`, `input_required`, `auth_required`), emits a deduplicated `trigger` inbox event via `kernel.submitInboxEvent()` (`a2a.task.updated` for A2A, otherwise `<kind>.job.completed`; dedupe `<kind>:<jobId>:a<attempt>:<state>`).

---

## 6. Follow-Up Implementation Checklist (P2–P3)

The hardened micro-kernel already provides the foundation (`sleeping`, `wait_for`, `inbox` deduplication, `interaction`, `outbox` retries, `task.executorKind`, `task.input`, `recoverOnBoot`). Status per item is marked below; remaining work is isolated and strictly additive:

### Phase 2A — Kernel & Loop Hooks (Small, High-Leverage)
1. **Done — Persist `external_ref_json` on `run`** (`packages/kernel/src/db/schema.ts`, `store.ts`):
   - Stores `{ kind, remoteTaskId, endpoint, contextId?, cursor?, pollEventType?, meta? }` via `ctx.setExternalRef()` as soon as an external executor obtains a remote handle.
2. **Partial — External-ref recovery** (`packages/kernel/src/recovery.ts`):
   - Done: a residual `running` run with `remoteTaskId` + `pollEventType` is moved to `sleeping` for the poller instead of `failed(process_crashed)`.
   - Planned: `Executor.resume(run)` hook for executors that need custom re-attach.
3. **Planned — Add `AsyncToolPendingHandle` handling in `agent-loop.ts`** (`packages/shared/src/extensions.ts`, `packages/runtime/src/harness/agent-loop.ts`):
   - Detect `__asyncPending` return from `tool.execute()`, suspend via `waitFor`, and backfill `tool.result` when woken by `async_tool.completed`.
4. **Done — Implement unified `AsyncJobPoller`** (`packages/runtime/src/triggers/async-poller.ts`):
   - Scans `sleeping` tasks every tick, polls registered async handlers (currently `a2a`), and emits deduplicated `inbox` wake events.

### Phase 2B — Protocol & Domain Implementations
5. **Partial — MCP 2026-07-28 Tasks support** (`packages/domains/mcp-hub`):
   - Done: task-aware `callTool()`, `getTask()` / `updateTask()` / `cancelTask()` for `McpInspector`.
   - Planned: return `AsyncToolPendingHandle` from agent tool calls and a poller handler.
6. **External Executors** (`packages/domains/executors`):
   - Done — `A2aExecutor` (hand-written JSON-RPC client, no SDK): AgentCard discovery (+ authenticated extended card), streaming SSE, `sleeping` + `tasks/get` poller, `input-required` → `interaction`, `tasks/cancel`. Planned: push webhook endpoint in `RuntimeGateway`, `resume()`.
   - Partial — `RestExecutor`: sync streaming presets (`agno`, `mastra`, `dify`, `generic`) done; async `POST /jobs` / `GET /jobs/:id` mode planned.
   - Done — `AguiExecutor`: SSE normalization to `CanonicalEvent` + `raw` with stream abort cancellation.
   - Done — `CliExecutor`: local coding-agent CLIs (gated by `host.shell.enabled`).

### Phase 3 — Sandbox Async Execution & UI
7. **Planned — Async Sandbox Jobs** (`packages/domains/sandbox`):
   - Support sync fast path for short scripts and async job handle for long Pyodide/container data analysis runs, with dead-PID crash detection.
8. **Task Board UI** (`packages/ui`):
   - Display `sleeping` (with remote/tool job status & elapsed time), `waiting_interaction` (inline resolve cards), cancel (cascading remote `CancelTask`), and retry actions.

### Verification Gate (Required Tests)
- **Scenario A test**: Built-in agent calls mock async MCP tool → task enters `sleeping` → real process restart (`SIGKILL` / reboot) → poller resumes from SQLite → `async_tool.completed` wakes agent → balanced `tool.result` backfilled → task completes and notifies `outbox`.
- **Scenario A local-sandbox crash test**: Local async sandbox job killed with Nango → reboot detects dead job → backfills `INTERRUPTED_TOOL_RESULT` without blind replay.
- **Scenario B A2A test**: A2A task receives `remoteTaskId` → sleeps → hits `input_required` → survives restart → user resolves interaction → completes via `tasks/get` poll deduplication (exact-once wake) → cancel forwards `tasks/cancel`.
