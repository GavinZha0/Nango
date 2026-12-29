# Nango V2: consolidated final architecture and kernel review

> **Status (2026-12-29): frozen design reference — not maintained.** Its task list has been
> implemented (commits `22ce98a`…`abae48f`) and the remaining work moved to the single roadmap in
> §6.3 of [`nango-next-architecture.md`](../01-architecture/nango-next-architecture.md).
> Binding contracts and owner decisions live in
> [ADR-0006](../adr/0006-execution-contracts-and-approval-policy.md); live behavior is described in
> `docs/01-*` … `docs/04-*`. The three input reviews and the interim implementation plan were
> removed after consolidation; retrieve them from git at commit `abae48f` if needed. Keep this file
> for the rationale behind the contracts and for the deferred designs (reconnect cursors, durable
> identities, unknown-effect classes) to consult when their trigger conditions arise. Section 2.2's
> source tree and section 8.1's publication map are not work items.

**Decision, 2026-12-28: retain the architecture, change who owns execution state, and prove
delegation before adding more execution surfaces.** This is the recommended implementation order,
not a claim that the proposed contracts already ship. The three input reviews remain historical
records. The [last section](#9-implementation-order-and-exit-criteria) is the delivery plan.

Nango is a persistent AI engineering runtime for individuals and small trusted teams, with a
multi-client workbench built on it. It is also a place to experiment with how agents solve work.
The part that must stay predictable is what work was accepted, what actually ran, what remains
unknown, and who receives the result. The part that should be easy to change is how Nango chooses
agents, decomposes a goal, and evaluates alternatives.

**How to use this document.** Section 1 records the evidence at the reviewed revision.
Sections 2-8 specify the **target design**. Current behavior is called out explicitly where it
differs. Diagrams describe the target, not an inventory of shipped capabilities. Paths in the
evidence refer to the old layout; paths in the proposed tree are destinations.

| Design question | Start here |
| --- | --- |
| Where does a change belong? | [Runtime boundaries and proposed source tree](#2-target-architecture-and-ownership) |
| What survives a restart? | [Task execution, state transitions and recovery](#3-the-durable-execution-contract) |
| How does an action become an authorized effect? | [Invocation and approval](#4-one-invocation-path-not-one-path-for-all-io) |
| What does the model see on the next step? | [Transcript and context](#5-model-continuity-human-input-and-memory) |
| Who delegates, waits and reports back? | [Nango and teams](#6-nango-specialist-agents-and-teams) |
| Who receives a result while offline? | [Delivery and reconnect](#7-always-on-and-multiple-clients) |
| Which formal document changes with each decision? | [Publication map](#81-publication-map) |

## 1. Decision and evidence

Keep one long-lived Node daemon per data directory, native SQLite WAL, local files as the authority
for shared definitions, the thin UI, and the zero-third-party-dependency kernel. Keep the distinction
between a session, a durable task, and an execution attempt. Keep the seven primitives and the
existing step transaction. Do not replace them with a graph engine, broker, distributed scheduler,
or a second database. **Do not sign off on unattended multi-agent execution yet.**

The highest-impact failures are not missing features. A transaction can silently stop protecting
later writes, a parent can wait forever or resume for the wrong group, and a model can see both
failure and success for the same approved call. Changing only the prompt or adding a heartbeat
cannot repair these failures.

### Inputs and adjudication

Reviewed V2 `ea02420` with current working-tree design documents and V1 `de0a601`. The three
reports overlap and cite one another; agreement is not three independent reproductions.

| Input | Adopt | Amend or defer |
| --- | --- | --- |
| A. Calibrated architecture review (removed; git `abae48f`), sections 1-15 and B1-B14 | Tool facts near providers, central decisions, separate model transcript, fit-aware result handling, shared testing infrastructure. | The interactive approval override is not effective at the final gate. Not every human response is a tool result. Do not bundle all changes into a database reset or make idle LLM wake mandatory. |
| B. Devin review (removed; git `abae48f`), H1-H4, A1-A6, C1-C3, D1-D7 | Atomic terminal delivery, invocation by origin, use-point path enforcement, task-bound approval context, common runtime startup and prompt composition. | A universal wait timeout does not repair joins. A run-local sequence cannot resume a whole session. Avoid unrestricted script preapproval, automatic replay by call index and a migration framework. |
| C. Runtime-kernel review (removed; git `abae48f`), sections 1-5 | Matched receipts, exclusive runtime ownership, safe shutdown, bounded history, offline delivery, and the distinction between observations and actions. | Move the first proof of Supervisor and Team delegation **ahead of** the proposed three-suite demonstration. Keep the suite as a later consumer, not the test harness for designing the kernel. |
| Independent review and latest owner direction | Task-centered runtime; Nango as the primary conversational coordinator; agent and team strategies as experiments over common execution semantics. | Inbox/Outbox are partial infrastructure, not a shipped always-on product. Fix current incorrect transitions now; design proactive behavior separately. |

V1 already distinguished synchronous and background delegation in
`src/lib/runner/supervisor-tools.server.ts:274-405`. Preserve that user experience. Do not copy the
separate execution paths in V1's `verification/runner-mcp.ts`, `evaluation/eval-runner.ts` and
`web-auto/runner-mcp.ts` under `src/lib`. They share some utilities but not one lifecycle.

### What was actually verified

The following are isolated observations using the real V2 store and kernel, synthetic executors or
the AI SDK mock model, not production incidents. Paths below are relative to `packages/`.

| Observed on macOS | Consequence and source |
| --- | --- |
| After a failed `BEGIN IMMEDIATE`, a later callback inserted a row, threw, and left **one row instead of zero**. | `kernel/src/db/client.ts:46-59` increments depth before `BEGIN` outside `try`. The next transaction is treated as nested. |
| Opening a second kernel on the same test directory and booting it marked the first kernel's active task failed. | `runtime/src/dev-server.ts:60-75,410-447`: recovery and triggers precede port binding. A port conflict is too late. |
| Recovering the last running child left `child=failed`, `parent=sleeping`, zero join messages. A throwing executor on a notify task created two `task.failed` rows. | `kernel/src/recovery.ts:99-119`, `kernel/src/kernel.ts:520-626`: status, parent delivery and notifications have different writers. |
| **Additional orchestration reproduction:** a parent sleeping for group B ran to completion when only group A finished. | `kernel/src/kernel.ts:602-610` tests only whether the parent is sleeping. `kernel/src/inbox-outbox.ts:89-133` calculates membership by group label alone. A different wait must remain intact. |
| With the lane occupied while two external tasks received their events, A received B's payload and B received none. | `kernel/src/kernel.ts:407-427` selects the latest session event and consumes the batch. This was a mock external executor, not a live A2A server. |
| On graceful stop after a journaled `tool.call`, boot started attempt 2 with zero backfills. | `kernel/src/recovery.ts:45,187-227` treats interrupted and crashed attempts differently. A repeat effect is possible, **not** evidence that one actually occurred. |
| One approved mock call produced both a synthetic interruption and `{written:true}` for the same call ID in the next model request. | `runtime/src/harness/agent-loop.ts:190-241,352-432`: reconstruction precedes applying the pending approval. This is not evidence of two physical writes. |
| A fresh 5,000-character result lost its tail with `compactedCount=0` and a misleading BlobStore hint. | `runtime/src/harness/compaction.ts:53-79` trims before checking total size; `kernel/src/store.ts:545-553` does not necessarily externalize that result. |

Test evidence is limited to Node 24.15.0, **not** the required Node 26 matrix. The earlier kernel,
hardening, schedules and integration selection passed 28/29. The failed assertion was the
Windows-style read-only root on macOS (`kernel/tests/primitives-security.test.ts:234-244`), not
proof of native Windows behavior. The follow-up workspace, async-poller and integration selection
passed 9/10, including real process recovery. The watcher timed out at 30 seconds
(`runtime/tests/workspace.test.ts:146-162`); C saw it pass separately. Treat this as intermittent,
not resolved or a proven production failure. Check watcher readiness and event observation before
changing the timeout. Selections overlap; do not add the counts. No full provider, installer,
multi-user or three-OS certification is implied.

## 2. Target architecture and ownership

One client may connect to multiple runtimes. **Each task belongs to exactly one runtime for its
entire lifetime.** Switching servers changes the client's view, not task ownership. File paths,
working directories, command execution, credentials and schedules refer to the selected runtime's
host. A remote agent is an execution target with a local task and a remote handle, not another
writer to the local ledger. Never share a WAL database between servers.

### 2.1 Runtime boundaries

**Figure 1. Deployment and execution ownership.** A solid arrow is a request or an operation;
a dotted arrow is a returned observation or a committed update. The dashed connection from a
remote agent is a protocol response, not database access.

```mermaid
flowchart TD
    C["Desktop / Web / API client"] -->|select A| G
    C -->|select B| B["Runtime B: independent data and tasks"]
    subgraph A["Runtime A - one daemon on one host"]
        G["Authenticated gateway"] --> S["Resolve target and submit"]
        T["Schedule or enabled trigger"] --> S
        S --> K["Kernel: lifecycle and lanes"]
        K -->|claim run| E["Selected executor"]
        E --> H["Built-in agent harness"]
        E --> X["External adapter"]
        E --> D["Later: test or code executor"]
        H -->|control operations| P["Kernel primitives"]
        P --> K
        H --> I["Tool Runtime"]
        D --> I
        I --> V["Local and protocol providers"]
        K --> DB[("SQLite ledger and blob references")]
        DB -. committed facts .-> R["Queries and delivery"]
        R -. updates .-> G
        W["Workspace definitions"] --> S
    end
    X -->|submit or inspect| RA["Remote agent"]
    RA -. status or result .-> X
    G -. snapshot and events .-> C
```

The executor reports outcomes to the kernel through the attempt contract in Figure 3. A provider
resolves credentials at use time; neither the workspace nor the ledger carries secret values.
The diagram shows runtime control flow, not package imports.

| Owner | Responsibility | Not responsible for |
| --- | --- | --- |
| Kernel | Legal transitions, attempt identity, atomic journal/checkpoint, waits, parent receipts, cancellation, recovery, lanes and notification intent. | Choosing a model, team topology, prompt, SQL dialect or client presentation. |
| Runtime | Resolve a submitted target, strategy and operating context; assemble services; run the harness, policy, invoker, triggers and delivery adapters. | Rewriting task status from arbitrary routes, strategies or SDK callbacks. |
| Executor / strategy | Execute a target, report progress and an explicit outcome, or request a durable suspension. Strategies choose the next action. | Inferring success from a closed transport or independently committing terminal state. |
| Domain provider | Describe the resource touched, implement the operation, enforce resource-specific constraints and report a result or handle. | Scheduling retries or inventing a second approval lifecycle. |
| Client | Submit intent, display state, answer interactions and reconcile updates. | Owning an in-flight task or supplying authoritative identity, grants or execution status. |

Use the existing database and narrow the mutation API first. A small journal for `append` and
`checkpoint`, plus explicit kernel lifecycle operations, is enough. Read-only queries need not be
hidden behind forwarding classes. Move Inspector history and search projections out of the core
when touched. FTS can be rebuilt; a schedule watermark cannot be separated from task creation.
Preserve the transaction in `runtime/src/triggers/schedule-trigger.ts:318-347` even if table
ownership moves. Keep `PRAGMA user_version` until real independent migration owners exist.

### 2.2 Source layout and dependency rules

**Figure 2. Allowed source dependencies.** Arrows point from importer to dependency. This is
deliberately different from Figure 1: the kernel calls an executor at runtime without importing
its implementation. The gateway exposes DTOs; a browser bundle never imports the daemon.

```mermaid
flowchart BT
    UI["UI and client protocol"] --> S["shared: portable contracts"]
    K["kernel: durable execution"] --> S
    R["runtime: assembly and harness"] --> K
    R --> S
    R --> D["domains: providers and external adapters"]
    D --> S
    D -. only shared kernel services when needed .-> K
    K --> N["Node built-ins"]
```

The following is a **destination map**, not a request to create every file up front. Paths
are relative to the repository root. Entries marked `+` are proposed extractions or new
boundaries. Unmarked paths exist; some will lose responsibilities. Grouped file names denote
siblings, not new packages. Keep the current package names and test locations.

```text
packages/
  shared/src/
    contracts.ts, events.ts, extensions.ts   Records, public events, executor/provider contracts
    protocol.ts, workspace.ts, config.ts       Wire schemas, definitions, single-source defaults
  kernel/src/
    kernel.ts                                Public commands, wiring, post-commit dispatch
    lifecycle.ts                         +   Claim, suspend, wake, finish, cancel, retry
    journal.ts                           +   Attempt-bound append and step checkpoint
    primitives.ts                            Spawn, join, send, handoff, wait, plan, ask
    scheduler.ts                             FIFO lanes and concurrency, no database policy
    inbox-outbox.ts                          Match receipts and dispatch committed intents
    recovery.ts                              Inspect residual state, request normal transitions
    security.ts                              Hard invariants and policy verdict contract
    path-jail.ts                         +   Shared host-path resolution and access checks
    db/
      client.ts, schema.ts, blobs.ts          Connection, synchronous transactions, physical storage
    store/                               +   Replaces the current store.ts as slices move
      sessions.ts, tasks.ts                   Session ownership, tasks, parent and group queries
      runs.ts, interactions.ts                Attempts, events and human decisions
      messaging.ts, checkpoint.ts             Receipts, intents, atomic step writes
  runtime/src/
    dev-server.ts                            Parse arguments and start the runtime
    create-runtime.ts                    +   Acquire ownership, assemble, start and stop services
    dispatch.ts                          +   Resolve agent/team, strategy, origin and task brief
    harness/
      builtin-executor.ts, agent-loop.ts      Adapt strategy outcomes; drive the SDK loop
      transcript.ts, prompt-composer.ts   +   Ordered model history and request assembly
      compaction.ts                          Bound history without changing execution facts
      strategies.ts                          ReAct, routing and strategy registration
      orchestration/                     +   Extract only as delegation behavior is implemented
        supervisor.ts, plan-execute.ts        Choose assignments; validate and advance waves
        team.ts                               Leader and member selection, bounded coordination
    tools/
      registry.ts                            Discovery, names, schemas and bindings
      invoker.ts, execution-barrier.ts    +   Run authorized actions and coordinate conflicting I/O
      results.ts, coedit.ts               +   Sanitize, page results; adapt client draft calls
    guardrails/, credentials/                 Domain checks, vault and scoped resolution
    triggers/                                Schedule and polling adapters, not task state owners
    gateway/                                 HTTP, WS, subscriptions and authenticated decisions
    projections/                         +   Search, Inspector history and notification queries
    workspace/, config/, memory/, llm/        Definition loading, settings, recall, model adapters
    skills/, kb/                             Keep current domain placement until reuse warrants a move
  domains/
    executors/                               External protocol and CLI adapters
    mcp-hub/, ssh/, datasource/               Domain discovery, effects and execution
    local-fs/, sandbox/                      Host and isolated resource adapters
  ui/src/                                    Runtime-scoped client state and presentation
tests/integration/kernel/                     Real-process, cross-package recovery scenarios
```

**Keep one write direction.** A strategy requests a primitive or records progress; the primitive
uses lifecycle and journal operations; those operations compose store writes in one transaction.
Store helpers do not call the scheduler, emit WS messages, or invoke providers. The scheduler
only runs committed work. A journal is a restricted writer for the claimed attempt, not another
database. Shared types describe results, not SQLite tables or SDK objects. No module should need
to import the application entry point to obtain a service.

### 2.3 Move responsibilities with the design change

| Current source under `packages/` | Destination and responsibility | Remove after cutover | Phase and proof |
| --- | --- | --- | --- |
| `runtime/src/dev-server.ts` | `create-runtime.ts` owns service lifetime; `dispatch.ts` resolves a target for every origin. | Startup side effects on import, independently assembled test/desktop daemons. | 1: start, drain and restart one temporary runtime through the same factory. |
| `kernel/src/kernel.ts`, `recovery.ts`, `primitives.ts` | `lifecycle.ts` owns transition predicates and transactional consequences; retain primitives as intent-level entry points. | Direct terminal SQL in the driver, independent recovery completion and duplicate `finally` delivery. | 1: cancellation, crash and ordinary finish take the same transition tests. |
| `kernel/src/store.ts` | Move statement groups into `store/` as their callers change. `journal.ts` exposes attempt-scoped writes; `store/checkpoint.ts` performs SQL in the caller's transaction. | Public unrestricted mutation from executors. Do not retain both `store.ts` and `store/index.ts` as competing implementations. | 1-2: no changed transaction boundary; event ordering and rollback tests pass. |
| `runtime/src/harness/agent-loop.ts`, `tools/registry.ts`, manual tool routes | Move effects to `tools/invoker.ts`, coordination to `execution-barrier.ts`, output handling to `results.ts`. | Raw provider execution from SDK wrappers, resume handlers and manual tool routes. | 2: the same fixture through all origins produces matching checks and one dispatch record. |
| `kernel/src/security.ts`, `domains/local-fs/src/index.ts` | Share `path-jail.ts` through an injected host-access interface; keep SQL, SSH and network decisions in domain-aware guardrails. | Divergent path algorithms and argument-name guessing as the final decision. | 2: native root, overlap and read-only cases agree at policy and actual I/O. |
| `agent-loop.ts`, `dev-server.ts` | `transcript.ts` reconstructs ordered model input; `prompt-composer.ts` assembles authorized fragments; `tools/coedit.ts` owns draft RPC. | History synthesized from display order, prompt concatenation in the launcher. | 2: compare the next request across a restart, not just the final response. |
| `runtime/src/harness/strategies.ts` | Keep simple strategies together; extract Supervisor, plan execution and team logic as each acquires independent behavior. | Hardcoded child `react`, hidden fallback and state writes from strategy code. | 3: one child, a batch and a team use the same kernel operations. |
| `kernel/src/store.ts` Inspector, FTS and export sections; `inbox-outbox.ts` | Move domain queries to `runtime/src/projections/`; keep transactional receipt and intent writes in kernel. | Domain-specific presentation and desktop payload construction in lifecycle code. | 4: rebuilding a read view does not create a task or resend a notification. |

**Change one boundary at a time.** First characterize behavior in the existing package tests,
then move one writer and its callers together. Remove the old path in the same change; do not
dual-write or add temporary legacy contracts. Separate mechanical file moves from schema changes
where possible. Moving a TypeScript file does not require moving a table. Leave a small cohesive
file intact if a proposed split would only add a forwarding function.

## 3. The durable execution contract

### 3.1 Own the data directory and transaction boundary

Acquire exclusive, OS-released ownership of the canonical data directory before constructing
mutable stores, migrating, recovering or starting timers. A second client connects to the existing
daemon or gets a clear refusal without mutating it. Release ownership last. A persistent PID file
alone is not a crash-safe owner. Fix `tx()` independently: enter nested mode only after successful
`BEGIN`, restore state on all exits, and permit only synchronous callbacks. No network or model
work inside a transaction.

Extract `createRuntime(options)` with `start` and `stop` from `runtime/src/dev-server.ts`.
Register all executors, policy and delivery dependencies before accepting or resuming work. Stop
intake and triggers first, quiesce active work while providers are still available, record remaining
uncertainty, then close providers, SQLite and the ownership handle. Currently SSH/MCP shut down
before `kernel.shutdown()` (`dev-server.ts:454-463`). Share this sequence across development,
service and desktop launchers.

### 3.2 One owner per transition

`shared/src/extensions.ts:51-57` exposes an event stream. `builtin-executor.ts:16-32` discards
`StrategyResult`; `kernel.ts:476-519` can infer completion from stream exhaustion. Keep streaming,
but require one explicit outcome or a confirmed suspension. A missing outcome is an executor
error. An adapter can translate existing protocol completion frames; do not require two terminal
events. The kernel must reject stale outcomes from an older attempt.

**Figure 3. From request to a recoverable result.** The first acknowledgement means accepted,
not finished. A schedule uses its fire slot instead of a client request ID. Each database
operation below represents a short local transaction, never a transaction across an SDK call.

```mermaid
sequenceDiagram
    participant S as Gateway or trigger
    participant K as Kernel
    participant DB as SQLite
    participant L as Lane
    participant E as Executor
    S->>K: Submit resolved brief and command identity
    K->>DB: Find existing command or create queued task
    DB-->>K: Commit task T
    K-->>S: Accepted T
    K->>L: Offer T after commit
    L->>K: Capacity available
    K->>DB: Claim queued T and create run R1
    K->>E: Start R1 with journal and cancellation signal
    E->>K: Report completed step
    K->>DB: Commit events, progress and usage
    alt Decision or external result needed
        E->>K: Suspend with interaction or wait
        K->>DB: Commit suspension and correlation identity
        K-->>L: Release slot
        Note over S,E: Clients may disconnect and the daemon may restart
        S->>K: Matching decision or result
        K->>DB: Bind receipt and queue T once
        K->>L: Offer T after commit
        L->>K: Capacity available
        K->>DB: Claim T and create run R2
        K->>E: Resume from committed progress and receipt
    else No wait needed
        Note over K,E: R1 remains the active run
    end
    E->>K: Explicit outcome for the active run
    K->>DB: Commit terminal facts, parent receipt and intents
    K-->>L: Release slot and offer eligible parents
    K-->>S: Publish committed update
```

**Figure 4. Task state, not run state.** These names follow `shared/src/contracts.ts`. A task
can cross several attempts. `waiting` is the old run's status; `waiting_interaction` is the
task's status. No suspended run is turned back into a running run.

```mermaid
stateDiagram-v2
    [*] --> queued: accepted
    queued --> running: claim new run
    queued --> cancelled: cancel before claim
    queued --> failed: target unavailable
    running --> waiting_interaction: decision required
    running --> sleeping: wait for result
    waiting_interaction --> queued: decisions ready
    waiting_interaction --> failed: expired by policy
    waiting_interaction --> cancelled: cancel
    sleeping --> queued: matched receipt or timeout
    sleeping --> cancelled: cancel
    running --> queued: safe interrupted boundary
    running --> completed: explicit success
    running --> failed: error or uncertain effect
    running --> cancelled: cancel
    failed --> queued: explicit retry
    cancelled --> queued: explicit retry
    completed --> [*]
```

`failed` and `cancelled` are terminal until an explicit retry. A refusal of one tool is a
tool result, not necessarily cancellation of the whole task. A timeout is a wake reason,
not evidence of remote failure. An unknown effect is recorded as such on a failed task;
it does not require an eighth task status. Session state is a view of its tasks, never the
condition for delivering a particular task's result.

| Transition | Commit together | After commit |
| --- | --- | --- |
| Submit / claim | Stable command or schedule identity, target and task; on claim, compare queued state, create run and mark running. | Enqueue once, then execute only the claimed attempt. |
| Step / suspend | Journal, step progress and usage; pending interactions or wait identity and remote handle; matching task/run states. | Publish committed facts and release the lane and concurrency slot. |
| Resolve / wake | Verify recipient and live wait; record decision or matched receipt, close that wait, queue the task once. | Resume in a new run of the same task. No new user turn is implied. |
| Finish | Check active attempt, persist terminal task/run, terminal event, final usage, parent result, matching wake and notification intent. | Enqueue eligible parents and dispatch notifications outside the transaction. |
| Retry | Explicitly authorize a new attempt on a failed/cancelled task; retain prior evidence and invalidate stale waits. | Never reopen a completed parent implicitly. |

Use the same finish operation for normal success, thrown errors, cancellation, expiry, missing
executor and recovery, including tasks cancelled before their first run. A stable terminal key
per task/attempt and recipient prevents duplicate local delivery. Cancel the appropriate owned
descendants, stop scheduling new work for them and request remote cancellation where supported.
An unconfirmed remote cancellation is not proof of rollback. Late completions may be recorded as
observations but cannot replace a newer outcome.

### Durable identities and conflict rules

The keys below describe the information a writer must compare. Reuse existing IDs and typed
payloads where possible. Add indexed columns only for lookup, uniqueness or atomic predicates;
this is not a proposal for a new table per row.

| Record or operation | Stable identity and minimum data | Duplicate or stale input |
| --- | --- | --- |
| Submission | Verified owner, origin and command ID plus target/brief identity; for cron use schedule ID and scheduled fire time. | Same request returns the same task. A different request reusing the ID is a conflict. Manual runs do not advance the cron watermark. |
| Attempt | Task ID, increasing attempt number, run ID, execution target and start reason: initial, resume or retry. | Only the current claimed run may commit progress. A second queue offer is harmless. |
| Logical call | Task ID and stable invocation ID, original SDK call ID, resolved target, normalized non-secret input reference and dispatch state. | Do not use a bare provider call ID across a session. A changed action is not an approved replay. |
| Human decision | Interaction ID, owner, task, requesting attempt and optional invocation ID. | First valid resolution wins. Return the recorded state to another client; do not enqueue twice. |
| Wait and receipt | Task ID, wait generation, expected source and correlation key, optional deadline, matched inbox ID. | A receipt binds once. A poll started for generation 1 cannot satisfy generation 2. |
| Child group | Parent task, plan revision, wave/group ID, closed membership and expected child attempts. | A reused display label cannot merge groups. An earlier attempt cannot replace a selected retry. |
| Delivery | Terminal fact ID, recipient and channel; disposition and retry time. | Retry the same delivery identity, not the task. A remote sink may still deliver more than once. |

For concurrent cancel, finish and timeout, the first **valid committed** transition wins.
Re-read state inside the write transaction. A losing writer returns the committed disposition
or a conflict, never a compensating transition. If a process stops between commit and notification,
the queues are reconstructed from committed rows. This is why memory-only flags are insufficient.

### 3.3 Joins and recovery

Use a kernel-issued group identity scoped to the parent and plan wave; model-supplied labels
are display names. Commit the complete membership, child links and parent's intended wait
before dispatch, using `spawnBatch` as the starting point. If spawning is incremental, close
membership explicitly before deciding the group is complete. Do not let the first fast child
complete an open group. Until incremental groups are needed, prefer a single batch.

On each child terminal transition, store its outcome. Wake only if the specific parent, group
and current wait match. If the result preceded the wait, registration must find the persisted
result. The same rule applies to `continue` and timeout events. At boot reconcile queued tasks,
pending decisions, completed groups with waiting parents, and missing delivery intents. Repair the
parent transition even if a deduplicated notification already exists. Do not depend on a timeout
or a background agent to repair state.

For both graceful stop and crash, distinguish:

- **Not started or safely repeatable:** resume from the last committed boundary.
- **Known result:** reuse it, including the original call identity.
- **Known external handle:** inspect the existing job, never resubmit it as a fresh job.
- **Effect started, outcome unknown:** persist an interrupted/unknown result and require
  verification or an explicit retry decision. Do not silently let a new model turn repeat it.

An approval request is not evidence an effect started. Record the difference before external I/O.
Exactly-once local transition does not imply exactly-once external effects. Use provider
idempotency keys when supported; never infer idempotency from equal arguments.

**Figure 5. Boot and shutdown use the same effect classification.** After acquiring ownership,
recover active attempts before reconciling waiting parents. Run the final queue scan only after
all execution services are registered. This diagram concerns residual work, not completed tasks.

```mermaid
flowchart TD
    A["Quiesced shutdown or exclusive boot"] --> B{"Residual task state"}
    B -->|queued| Q["Keep queued"]
    B -->|waiting or sleeping| W["Reconcile decision, group or wait receipt"]
    B -->|active attempt| C{"What is durably known?"}
    C -->|remote handle| H["Restore wait and inspect existing job"]
    C -->|effect dispatched, no outcome| F["Record unknown effect and fail for review"]
    C -->|safe boundary or committed result| R["Preserve progress and queue safe continuation"]
    W -->|not ready| P["Preserve wait without a slot"]
    W -->|ready| M["Bind matching receipt and queue once"]
    W -->|expired interaction| X["Apply expiry policy"]
    F --> T["Commit terminal consequences"]
    X --> T
    T --> J["Reconcile affected parent waits"]
    Q --> Z["At boot, schedule committed queued tasks"]
    R --> Z
    M --> Z
    J --> Z
```

On shutdown, stop after recording the dispositions; do not start new attempts. On unexpected
loss, a model step without a checkpoint is not automatically safe: inspect **all** its dispatch
records first. If a remote submission may have succeeded but no handle was saved, treat it as
unknown unless the provider can resolve the original request identity. A restart of the recovery
pass itself must reach the same result without another parent wake.

## 4. One invocation path, not one path for all I/O

Normal SDK calls, approval resume and Inspector currently have different execution code
(`runtime/src/harness/agent-loop.ts:352-421,465-580`, `runtime/src/tools/registry.ts:20-66`,
`runtime/src/gateway/routes/mcp.ts:91-145`). Extract one runtime invocation function. Keep the
registry responsible for names, metadata and model-visible schemas.

**Figure 6. One action, including after approval.** The two checks answer different questions:
does the action need a decision, and is this exact action still permitted now? No worker or
resource lock is held while a human decides.

```mermaid
flowchart TD
    A["Agent, automation or manual request"] --> B["Resolve real tool, actor and effects"]
    B --> C{"Current scope and hard constraints"}
    C -->|deny| D["Record refusal without dispatch"]
    C -->|permitted| E{"Approval required and missing?"}
    E -->|yes| F{"Caller can suspend?"}
    F -->|no| D
    F -->|yes| G["Commit interaction and release slot"]
    G -->|refused| D
    G -->|approved| H["Load frozen action and decision on resume"]
    H --> B
    E -->|no| I["Acquire coordination and recheck at use"]
    I -->|not permitted| D
    I -->|permitted| J["Commit dispatch before external effect"]
    J --> K["Invoke provider with deadline"]
    K -->|result or error| L["Sanitize and store final result"]
    K -->|job accepted| M["Persist handle and suspend"]
    M -->|matched completion| L
    D --> N["Return one correlated disposition"]
    L --> N
```

The approval edge carries a receipt, not a Boolean override. If the resolved operation differs
from the approved one, invalidate the receipt. An invocation that cannot suspend returns a
structured refusal; a later request can supply a newly authorized bounded operation. If an
already dispatched action loses its response, follow Figure 5 instead of reporting a known error.

1. Resolve the real target, including smart MCP wrappers. Derive actor, origin, task/run or
   manual request identity, working directory and attendance from server-owned context.
2. Evaluate current scope, hard constraints, risk and any required human decision. SDK preflight
   maps this decision to the model protocol; it does not authorize a different later invocation.
3. Bind approval to the concrete action, normalized arguments, target and actor. Recheck current
   hard rules and grants on resume. A changed target needs a new decision. Record dispatch before
   performing the effect, not when a model merely proposes it.
4. Apply appropriate read/write coordination, timeout and cancellation. Sanitize success and
   failure before exposing results. Persist result or asynchronous handle, usage and timing once.
   Use the same logical call ID throughout, regardless of the number of attempts.

Agent, scheduled, test and Code-Mode actions share this function. Manual Inspector/SQL previews
reuse constraints and result handling with a real manual request ID, not fake task IDs. A click
does not authorize later automation. A non-suspendable script may use bounded predeclared actions;
stop on an unapproved action rather than replay the entire script. Control operations such as
`ask` and `spawn` use the journaled kernel primitives, not an ordinary file-write barrier.
Personal/shared memory writes are real effects. Asset CRUD, human PTY streams, inference and voice
transport keep their own authenticated domain APIs. A remote executor's internal tool frames are
observations, not locally authorized invocations.

### Policy decisions and corrections

Treat B's D1-D7 as recorded product direction, not deployed behavior. Maintain current hard rules
until a contract change is explicitly reconciled across project rules, documentation and tests.

| Decision | Source check and recommended implementation |
| --- | --- |
| D1, D2: host execution and risk | `shared/src/config.ts:31-35` enables shell; CLI reads the same switch. Default both off. `kernel/src/security.ts:278-292` makes high risk conditional. In `auto`, high risk, unattended writes and writes without a write grant require approval regardless of broad allow. Keep `isWrite` independent. When converging to low/high, preserve all existing critical and explicit approval requirements as high. Do not downgrade unknown commands by guessing. |
| D3, A6: interactive override | The WS map feeds tool construction (`dev-server.ts:290-293`), but the final gate reads the agent grant. Persist effective mode, actor and provenance on submission, not in session memory alone. Same-task resume preserves that decision, subject to current restrictions. Only explicitly synchronous delegation is eligible for inheritance; scheduled, detached, heartbeat, webhook and new wake turns are not. The current project rule reserves `never` for an explicitly configured agent: reconcile that rule **before** enabling a broader interactive override. No mode overrides hard denies. |
| D4, D7: directories | `kernel/src/security.ts:173-197` uses space as a fallback; `domains/local-fs/src/index.ts:258-274` resolves roots separately. Keep space available, allow a user-selected temporary host working directory independent of globally authorized roots, and respect `ro`/`rw`. Normalize on the runtime host; blocked data, secrets and protected control writes win. Define overlapping-root precedence explicitly and test it. Validate actual local I/O including transfers, DB files and mounts. A path helper is not subprocess confinement. Do not implicitly choose a home directory for background work. |
| D5: MCP | `domains/mcp-hub/src/index.ts:255-317` treats empty bindings as all enabled. Empty must mean none for agent discovery, search and invocation. Smart `call_tool` already checks an available allowed set (`:402-418`); retain group filtering and resolve current bindings. Do not silently grant future servers. Server annotations inform policy, not authority. |
| D6: data | A clean pre-release baseline is acceptable in principle, not a prerequisite for these fixes. Group necessary schema edits only after the contracts settle. Identify affected data and obtain explicit confirmation before any destructive reset. No compatibility layer or data deletion is part of this review. |

Guardrail facts belong near the resource; policy decisions and explanations should be consistent.
Do not infer all resource effects from tool or argument names. A central visualization can follow
later. For B13, apply the common outbound policy to probes, use service-scoped credential resolution,
and verify passwords without issuing a login token. The unlock route currently **discards** the
login result and scopes entries to the requesting identity (`gateway/routes/credentials.ts:164-177`).
Protect data directories with native owner-only permissions, use the intended OS-backed secret
storage, and apply secret-safe handling at stream, journal and log boundaries. No blanket claim
of observed disclosure is justified. Correct stale path comments in `config/store.ts` and
`credentials/vault.ts` when touched.

### Origin-specific execution contracts

| Origin | Who can decide? | Where the result belongs |
| --- | --- | --- |
| Interactive agent | Verified owner through a persisted interaction when required. | Invocation journal and one model result for the original call. |
| Scheduled or detached agent | Its own unattended policy, never the last open chat's toolbar value. | Same journal; notify the owner when a decision is pending. |
| Inspector | The operator requests one concrete action; no authority over future calls. | Scoped manual history with sanitized inputs, duration and output. No fabricated run. |
| Test or code executor | Only operations admitted by its bounded plan and current policy. | Case or step evidence linked to invocation identity; unexpected requests stop at a safe boundary. |
| Remote agent | Nango controls the outbound request and any local callback it accepts. | Record remote observations separately from local dispatch. A remote question becomes an interaction. |

For tools offered through different aliases, resolve one canonical provider and operation before
classification. Use the provider's resource identity for coordination. Keep today's in-run
read/write barrier initially; do not claim it serializes independent sessions. If a resource
requires exclusive use across runs, enforce that at the resource adapter, for example a dedicated
browser context. Never hold that resource merely because an agent is awaiting approval.

## 5. Model continuity, human input and memory

Keep three representations with distinct purposes, not three copies of every payload:

| Representation | Authority | What not to infer from it |
| --- | --- | --- |
| Execution journal | What was requested, dispatched, observed, decided and committed. | Original model message order from event arrival order. |
| Model transcript | Ordered user input, assistant parts, grouped calls, correlated results and necessary continuation fields at a stable step boundary. | Whether an external write really occurred. |
| Client projection | Readable messages, progress, interactions, task board, trace and search. | Whether a disconnected user saw an event. |

**Figure 7. Agent step and the three consumers of its output.** A token may be displayed
before a commit. Only a committed message advances the durable transcript cursor.

```mermaid
flowchart TD
    A["Task brief and committed step cursor"] --> B["Build next model request"]
    T[("Ordered transcript")] --> B
    M["Authorized catalog, memory and matched input"] --> B
    B --> C["Model step"]
    C -. transient deltas .-> U["Client view"]
    C --> D{"Step intent"}
    D -->|action| I["Invoker or control primitive"]
    I -->|pending| W["Commit pending call and wait"]
    W -->|resume exact call| I
    I -->|final result| E["Commit ordered step and usage"]
    D -->|answer| E
    E --> T
    E --> J[("Execution journal")]
    J --> U
    E --> F{"Continue?"}
    F -->|yes| A
    F -->|no| O["Explicit outcome to kernel"]
```

On the resume edge, a question consumes its answer, a remote job consumes its matched result,
and an approved but undispatched tool returns to Figure 6. The edge does **not** mean repeating
an operation. The transcript and journal can share a transaction and storage; the distinction
is their ordering and readership.

Store structured model messages once as a private checkpoint payload or typed journal event,
not as arbitrary provider responses exposed to clients. Retain only validated fields required
for continuation. Keep the pre-effect journal entry even if the model step never ends.
`reconstructHistory` currently infers order from calls saved before text and results saved at
step end. Verify the actual next request across restart, including parallel calls and mixed
text/tool steps. Do not claim a specific provider failure without a provider test.

For tool-originated `ask`, bind the SDK call ID, suspend, then return the real answer as one
deferred tool result. Do not emit a placeholder result and a second answer. Approval authorizes
the call; the eventual execution or rejection supplies its result. Preserve ordinary user
follow-ups as user messages. Plan confirmations and external input requests may have no SDK
tool call. Persist decisions once and route them to their exact consumer, not also through a
generic inbox drain. UI forms, A2UI and client-assisted input can evolve independently.

Keep fresh results intact when they fit. Otherwise save the sanitized content first and provide
an honest preview, length and owner-checked paged reference, never an arbitrary host path.
Budget before the next request using available model limits, observed usage and a conservative
estimate for new material. Prune old consumed results first; do not split call/result groups.
Use a stable transcript boundary, not a message index mapped to unrelated event IDs.
`kernel/src/store.ts:640-659` filters by row insertion but orders by task creation and attempt;
use a consistent order across interleaved resumes. Unify the default 30 vs 12 step discrepancy
while retaining explicit planner limits. Exhausting a budget is not proof of goal completion.

Keep task progress (goal, constraints, plan, completed steps, results, next action) recoverable
without a summary model. Session summaries aid collaboration; personal and project memory span
tasks and cannot substitute for checkpoints. Keep tool instructions with providers and assemble
the stable agent identity, authorized catalog, frozen memory and dynamic turn context centrally.
Keep client/editor context and external observations out of privileged instructions. Frame raw
inbox data with `formatInboxAsData()`. Defer vector search, autonomous memory editing and prompt
preview UI until the replay and budget tests pass.

**Worked replay example.** The assistant emits text followed by calls A and B in one turn.
A returns data. B requests approval. Persist the original ordered assistant parts, A's result
and B's pending identity. Stop before the next inference. On approval, dispatch B once if still
permitted; on refusal, produce B's denial result. The model's next input contains the original
assistant turn followed by one result per call, in the provider's required grouping. Do not send
a synthetic error for B while waiting, replay A, or append the approval again as a user message.
If A is too large, both the live and restarted paths use the same bounded result representation.
The UI may show A immediately while B remains pending.

## 6. Nango, specialist agents and teams

**Nango is the default front door, not the scheduler.** A user can give Nango a goal and receive
one accountable answer without selecting a topology. Keep direct specialist sessions for focused
work and experiments. Neither Nango nor a secretary must stay in a model loop to keep work alive.

**Figure 8. Assignment is not handoff.** Nango retains the user conversation on every solid
delegation branch. A team task has one accountable leader even when its members run in parallel.
The secretary is a helper, not a second supervisor.

```mermaid
flowchart TD
    U["User goal"] --> N["Nango: clarify goal and expected result"]
    N --> Q{"What work is needed?"}
    Q -->|simple| A["Answer directly"]
    Q -->|one capability| S["Specialist child"]
    Q -->|independent briefs| G["Closed group of specialist children"]
    Q -->|known team| L["Team task: leader applies team mode"]
    Q -->|routine support| H["Secretary: bounded brief"]
    L --> M1["Member: evidence check"]
    L --> M2["Member: readiness check"]
    M1 --> J["Leader joins member outcomes"]
    M2 --> J
    S --> R["Nango receives correlated results"]
    G --> R
    J --> R
    H --> R
    R --> F["Answer with evidence and unresolved work"]
    A --> F
    N -. explicit change of contact .-> X["Handoff for subsequent conversation"]
```

### Separate the decisions

| Question | Decision maker | Example |
| --- | --- | --- |
| Who owns the conversation and reports back? | Session and explicit handoff | Nango remains the contact during delegation. |
| Who should do this work? | Supervisor or team leader, constrained by a server-resolved catalog | A specialist, external agent or named team. |
| How does that target work? | Its configured strategy | ReAct, plan-execute, routing, or an experimental team policy. |
| How does it run and survive interruption? | Executor and kernel | Built-in harness, remote handle, recorded wait, new attempt. |
| What should happen on completion? | Parent's explicit delivery contract | Return a result, notify only, or resume a specific synthesis step. |

`shared/src/workspace.ts:22-62` already separates role and strategy and defines team mode,
leader, members and concurrency. Team files are loaded, not executed. The current Supervisor
role gets an external catalog; the `supervisor` strategy adds coordination tools. Chat defaults
to `react` (`gateway/server.ts:633-641`), children and schedules also default to it, and
`BuiltinExecutor` silently falls back. Router is defined but unregistered. These are not yet
the owner-described routing semantics.

Resolve every submission on the server. Use the selected agent's strategy unless an explicitly
permitted experiment overrides it. For a team, use team mode to coordinate the leader's team
task; members retain their own strategies. Resolve target, executor, version or concise definition
fingerprint, strategy, working directory and parent linkage at acceptance. Do not silently switch
agents because a session handoff or file edit happened while the task slept. Revalidate current
grants on use; if a required definition disappeared, report that explicitly. Reject unsupported
targets before accepting work, including scheduled `workflow` and `test_suite` until registered.
Carry the target ID, not just the schedule ID.

### Minimal delegation contract

Use a normal child task for every delegation. A target is an agent or team reference, not an
arbitrary model-selected executor. Pass a brief containing the goal, relevant constraints,
expected result, selected evidence references and budget. Do not copy the full parent transcript,
credentials or a union of member tools. Keep the same verified user and runtime throughout.
Resolve available local, external and team candidates from capability descriptions and current
availability. Nango can answer directly when delegation adds no value, ask for missing intent,
choose a focused specialist for one capability, or split genuinely independent work. Record the
selected target and a short operational reason, not private model reasoning.

| User experience | Execution mechanics |
| --- | --- |
| Direct answer | Run Nango's own loop. Do not create a subordinate for trivial work. |
| Synchronous delegation | Spawn one child and durably wait. Release the parent's slot, even with concurrency one. Resume the same parent to present the result. Synchronous describes the user's answer, not a blocked promise. |
| Background notification | Give the user a task reference immediately. Run independently; completion updates the board and notifies without requiring another model turn. |
| Background synthesis | Keep the logical parent sleeping for the result while allowing new chat turns. Resume that parent when matched. If the parent was deliberately completed, only an explicit continuation policy may create a linked new task. |
| Parallel work | Commit a bounded batch of independent children, wait for its exact group, and synthesize from persisted outcomes. Use subsequent waves only for actual dependencies. |
| Team delegation | Create one team child. A leader or team strategy assigns member children and returns one accountable result to Nango. Preserve the member evidence tree. |
| Handoff | Explicitly change who handles subsequent conversation. Delegating work must not silently change the user's contact. |

`deliveryMode` should not determine lane sharing, attendance or permission inheritance.
`kernel/src/primitives.ts:28-55` currently shares the parent session for `notify` and defaults
children to unattended. Give independently executing children internal sessions/lanes, preserve
the user's task tree in the board, and keep one writer per conversational turn. Default detached
work to unattended. Limit delegation depth, active children, rounds and total work per root using
small internal defaults. Respect global, user and team concurrency caps; waiting parents consume
none. Prevent recursive self-delegation and repeated unchanged plans. Scope status, send, cancel
and retry to the permitted task tree, not just a group name or guessed ID.

### Plan execution and experimentation

`runtime/src/harness/strategies.ts:166-185,233-280,302-324` accepts any unread join in the
session, marks terminal children done, sends title-only instructions and extracts a plan from
free text. Start with a validated list of steps, stable IDs, actionable briefs, result criteria
and optional dependencies. Reject unknown references and cycles. Dispatch only ready steps.
Persist links to children before execution. Never convert failed or cancelled steps to success.
Run synthesis with the intended agent context and explicit capabilities; recover evidence from
the task tree even after inbox consumption. Report partial results and a reason for blocked
steps. Bound re-planning and do not redo successful writes when revising a plan.

For example, Nango accepts "compare release readiness and propose a rollout." A QA team leader
dispatches independent test-evidence and operational-readiness checks. One member needs user
input. The leader and Nango release their slots. After restart, the user answers from another
client. A failed check remains failed; the leader reports the gap and Nango returns one qualified
recommendation. No deployment occurs merely because the analysis finished. This one scenario
exercises the architecture better than adding five more strategy names.

| Role | First useful behavior | Boundary |
| --- | --- | --- |
| Supervisor | Route, decompose, track descendants, clarify and synthesize. | Not a privileged user or a mandatory hop for deterministic work. |
| Specialist / team leader | Execute a bounded brief or coordinate named members. | No implicit access to every team member's resources. |
| Secretary | Use a small model for titles, pending-item summaries and progress digests when useful. | Detect deadlines and stale work deterministically first. No model polling an unchanged board, deciding approvals, repairing state or silently retrying work. |
| Tester | Prepare and run approved test plans through shared execution services. | Not a separate runner with separate recovery. |
| Evaluator | Judge supplied evidence against a rubric, tool-less by default. | Return a verdict, not a replacement execution status. |

Start experiments with the same brief and fixtures under direct ReAct, specialist delegation and
leader-led execution. Record strategy/version, result quality, duration, tokens, tool counts,
interventions and recovery outcome. Compare before adding debate, peer review or adaptive routing.
Use mock or read-only fixtures for repeated trials. An experiment changes the strategy, never
the journal, approval rules or ownership boundaries. No plugin marketplace or general DAG editor
is required.

### Reference execution: one goal across three levels

**Figure 9. Release-readiness review, with an interrupted human decision.** T0-T3 are logical
tasks on the same runtime. Every resumed task gets a new run. The two checks are independent;
the trace deliberately shows a valid execution with **one** global slot. With more capacity
they may finish in either order.

```mermaid
sequenceDiagram
    participant U as User
    participant N as T0 Nango
    participant L as T1 QA lead
    participant K as Kernel
    participant A as T2 Evidence
    participant B as T3 Readiness
    U->>N: Assess release readiness, do not deploy
    N->>K: Create T1 and wait for its report
    K->>L: Claim team task after T0 yields
    L->>K: Commit T2 and T3, close group G, wait for G
    K->>A: Claim T2 after T1 yields
    A->>K: Complete with evidence reference
    K->>B: Claim T3
    B->>K: Ask which release candidate to inspect
    K-->>U: Pending question for T3
    Note over U,B: Disconnect and restart while all slots are free
    U->>K: Answer from another client
    K->>B: Resume T3 with the answer once
    B->>K: Fail with missing operational evidence
    K->>L: Resume T1 for G with both outcomes
    L->>K: Complete report with a failed check
    K->>N: Resume T0 with T1 report
    N->>K: Complete assessment with qualified recommendation
    K-->>U: Persisted recommendation and evidence tree
```

| Task | Durable input and wait | Expected terminal evidence |
| --- | --- | --- |
| T0 Nango | User's assessment-only scope, team target, expected T1 result. | Completed assessment; readiness not established. No deployment action. |
| T1 QA lead | Team revision, member briefs, closed G containing T2 and T3. | Completed report with both member statuses. It does not mark every check successful. |
| T2 Evidence | Candidate test evidence reference and read-only brief. | Completed once. Restart must not rerun it. |
| T3 Readiness | Operational evidence requirement and a pending question linked to T3. | Failed with missing evidence after a single answer. The answer is not a new task. |

The lead's deliverable is a **report**, so a failed member can coexist with a completed report.
If the lead instead promises a verified pass and evidence is unavailable, it must report that
the goal was not met. Keep execution status, domain verdict and supporting evidence separate.
If the user cancels T0 while T3 waits, cancel its owned pending descendants and interaction;
retain T2's evidence. A late answer must neither restart T3 nor produce a successful T0.

For the first version, expose the same playbook to every strategy: inspect allowed targets,
submit a brief, inspect owned descendants, wait for a result or group, ask the user, and
return a report. Add a new primitive only when a real strategy cannot be expressed with these
operations. A secretary may summarize the pending question; it cannot answer on the user's behalf.

## 7. Always-on and multiple clients

There are three different promises: work survives client disconnects, waiting work resumes on
the correct input, and Nango can initiate new work proactively. The first two belong to the core.
The third is a later product policy. **An unread message is not permission to spend tokens.**

| Input | Recipient and action |
| --- | --- |
| User steering | Target the current task/turn, not the next unrelated task. If idle, make the user-facing follow-up behavior explicit. |
| User follow-up | Session FIFO. Atomically claim the item and create its task once, including after restart. |
| Child completion, join, remote job, timeout | Bind a receipt to the exact task and live wait in the wake transaction. Read only that receipt on resume. Late or duplicate events do not advance a different attempt. |
| Human decision | Bind the interaction to the owner, task and pending operation. Concurrent clients can decide it only once. |
| Notification | Persist a user-visible fact. No implicit model call or session wake. |
| Future heartbeat, webhook or idle continuation | An explicitly enabled rule may create a new deduplicated unattended task. Coalesce bursts, cap frequency/cost, prevent self-triggering and preserve event provenance. |

Reuse Inbox for directed input. Record a matched receipt or equivalent durable reference rather
than draining every unread non-follow-up item in a session. A broadcast needs a receipt per
recipient only if actual fan-out is required. Distinguish poll interval, wait expiry and job
deadline. A2A already queries when no usable wake result exists, then cancels if still running
(`domains/executors/src/a2a/executor.ts:227-234`). Resleep before the true deadline; cancel only
under the job's policy. Capture wait identity before starting a poll and check it on return.
Today only A2A is registered with the daemon poller; MCP Tasks in Inspector do not establish
agent-loop recovery. Add other handle types after matched wakes work.

Use Outbox for delivery intent, not as proof of user acknowledgement. No channel is registered
in the current daemon; missing channels are skipped and pending rows reread. Store a durable
per-user notification projection, create deliveries only for configured sinks, page pending work
and retry independently of compute lanes. Separate sent, seen and read. WS may signal a change;
it is not an offline inbox. A desktop channel is optional.

`ui/src/hooks/useNangoChat.ts:514-525` clears the active conversation on connection;
`runtime/src/gateway/server.ts:606-609` subscribes without replay. Preserve selection per runtime
and user. Deduplicate retried submissions using a stable request identity, not just an RPC ack.
On reconnect restore the board, pending interactions and session from a snapshot plus a durable
session cursor or per-run cursor set. Buffer live events across the snapshot boundary and dedupe
committed IDs. Token deltas can be transient. Do not put long-lived bearer credentials in WS URLs.

**Figure 10. A second client resumes the same work.** The subscription's initial snapshot and
cursor describe the same committed boundary. A second client needs no state from the first.

```mermaid
sequenceDiagram
    participant A as Client A
    participant G as Gateway
    participant K as Kernel and ledger
    participant B as Client B
    A->>G: Submit command C
    G->>K: Accept once for this owner
    K-->>G: Task T committed
    G-->>A: Accepted T
    Note over A,G: Client A disconnects
    K->>K: Commit pending interaction and notification
    B->>G: Authenticate and subscribe to owned session
    G->>G: Begin buffering committed updates
    G->>K: Read snapshot and high watermark H together
    K-->>G: Tasks, pending decisions and cursor H
    G-->>B: Install snapshot at H
    G-->>B: Deliver buffered events after H, then live events
    B->>G: Resolve the pending interaction
    G->>K: Compare pending state and commit decision
    K-->>G: Task T queued once
    G-->>B: Updated state and cursor
    A->>G: Reconnect with old cursor
    G-->>A: Replay missing committed changes or refresh snapshot
```

Use a per-runtime, per-user, per-session cursor. It must order all **durable changes exposed by
that subscription**, including changes between runs. Never advance it on an uncommitted delta.
If the cursor is missing, expired or the buffer overflows, restart from a fresh snapshot.
Reject a cursor from another ownership scope. Merge by stable event and interaction IDs; render
one pending card even when a snapshot and a buffered event overlap. If both clients answer,
the loser refreshes the recorded decision rather than opening a new interaction.

**When nobody is online:** complete ordinary tasks and persist notifications; keep decisions
pending until resolution or their own expiry. To add proactive continuation later, let a runtime
rule select eligible unhandled events, coalesce them by session, and atomically claim them with
one new unattended task. Do not create it when an existing wait already owns those events.
If budget or policy disallows a turn, leave a visible pending item instead of silently losing
work. A deterministic progress check can trigger a secretary digest only when something changed.

Equal rights do not mean a single identity. `runtime/src/gateway/auth.ts:92-106` currently returns
`DEFAULT_USER_ID` for verified identities. Before shared-server sign-off, demonstrate two real
identities through HTTP and WS, shared assets, separate personal credentials/memory, and correct
task, interaction, notification and result ownership. No hierarchical RBAC or local/team fork.

## 8. What to keep out of the critical path

- **Testing:** one suite task, immutable plan, common evidence and verdicts, three adapters.
  Create child tasks only for independently scheduled, resumable or cancellable cases. Separate
  infrastructure failure, assertion failure and judge verdict. Reuse the invoker and task tree.
- **Code-Mode:** begin with bounded scripts and brokered operations. Add explicit durable steps
  only where restart matters. Do not serialize arbitrary VM stacks or replay unknown effects.
- **Artifacts:** preserve V1's distinction between showing a result and saving a snapshot. A saved
  result has stable content, provenance and metadata independent of chat or a mutable analytics
  slot. Blobs are storage, not the artifact catalog. Trace reads the journal; voice is an adapter.
- **Code organization:** extract lifecycle, invocation, transcript and assembly by responsibility,
  not file length. Avoid speculative registries, multiple persistence engines and parallel
  schedulers. Keep prompt fragments local and assembly centralized; defer visualization.

Useful precedents: [OpenAI Agents SDK interruptions](https://github.com/openai/openai-agents-python/blob/main/docs/human_in_the_loop.md)
for per-call decisions, [LangGraph functional checkpoints](https://github.com/langchain-ai/langgraph/blob/main/libs/langgraph/langgraph/func/__init__.py)
for reuse of completed work, [SQLite WAL](https://www.sqlite.org/wal.html) for local durability
boundaries, and [Temporal activity idempotency](https://docs.temporal.io/activity-definition#idempotency)
for uncertain external effects. Adopt the specific behavior, not another runtime.

### 8.1 Publication map

Keep this review as the dated rationale. As each change is implemented, move the matching diagram
and its contract into the live page below **in the same change**. Mark any future branches as
planned or remove them from an as-built diagram. Link to the owning page from adjacent topics
instead of maintaining multiple copies. Do not replace the existing architecture HTML merely
because this proposal exists.

| Live owner | Material to promote | Verify against |
| --- | --- | --- |
| [Architecture overview](../01-architecture/overview.md) | Figures 1-2, package boundaries, actual source tree and composition root. | Imports, launchers and registered executors. |
| [Workspace and storage](../01-architecture/workspace-and-storage.md) and [desktop shell](../01-architecture/desktop-shell.md) | Single owner per directory, host semantics, startup and drain order. | Second-owner and graceful-stop tests. |
| [Kernel state and recovery](../02-kernel/state-machine-and-recovery.md) | Figures 3-5, transition table, stable identities, conflict and recovery rules. | Native transactions, real process termination and stale-attempt tests. |
| [Security and guardrails](../01-architecture/security-and-guardrails.md) and [credentials](../01-architecture/credentials-and-auth.md) | Figure 6, origin matrix, effective grants and use-point checks. | Same fixture through normal, resumed and manual paths. |
| [Agent loop and context](../02-kernel/agent-loop-and-context.md) and [HITL](../02-kernel/hitl-interactions.md) | Figure 7 and the two-call replay example. | Actual next model request and decision records. |
| [Orchestration primitives](../02-kernel/orchestration.md) and [agents and teams](../04-features/agents-orchestration-teams.md) | Figure 8 on the team page; Figure 9 and the T0-T3 scenario on the kernel page. | One-slot run, concurrent run, failed member and cancellation. |
| [Inbox and Outbox](../02-kernel/always-on-inbox-outbox.md) and [long-running tasks](../02-kernel/long-running-tasks.md) | Receipt routing, remote deadlines, notification vs proactive work. | Reordered completions, duplicate events and offline delivery. |
| [Protocol and gateway](../01-architecture/protocol-and-gateway.md) | Figure 10, cursor scope, replay boundary and conflicting decisions. | Two clients, two verified users, a disconnect and an overlapping live update. |

Each implementation change should name the old writer being removed, the new owner, the durable
facts before and after the change, and the smallest failing scenario that now passes. A change
that only moves files should preserve all four. Published diagrams must use the same status names
as the contracts and distinguish a completed report from a successful business verdict.

## 9. Implementation order and exit criteria

Priority describes dependencies, not an instruction to ship one large rewrite. Use small changes
with focused regression tests and update the corresponding live architecture or kernel document
when each contract changes. The phase numbers below are local to this review, not the old roadmap.

### Phase 0 - P0: contain known failures

- Repair transaction depth first. Add the failed-BEGIN/next-rollback regression. Default shell
  off, enforce explicit agent MCP scope and required high-risk approvals, and stop misrepresenting
  an inactive approval override. Preserve hard denies. Reject unregistered scheduled targets.
- Fix fresh-result truncation and false storage hints. Cover the contradictory approval result
  with a next-request assertion. Reproduce the path and watcher failures on supported Node.
- **Exit:** rollback leaves zero rows; empty scope mounts nothing; fitting results retain their
  tail; one approved call yields one final model result. Track native platform failures separately.

### Phase 1 - P0: make the kernel authoritative

- Establish data-directory ownership and shared startup/drain order. Introduce explicit executor
  outcomes, atomic claim/finish/suspend, narrow journal writes and post-commit scheduling.
- Bind receipts to waits, scope group membership and commit child links, parent waits and terminal
  delivery reliably. Reconcile on boot. Align graceful and crash handling for unknown effects.
  Keep schedule watermark atomicity and bound inactive Outbox work.
- **Exit:** a second daemon changes nothing. Kill before and after final-child commit; parent
  resumes once, including for a crashed child. Group A cannot wake B. Reverse two same-session
  completions without a swap. Race cancel/retry with a late result. No duplicate notification
  intent and no automatic reissue of an unknown write.

### Phase 2 - P0: unify actions and model continuity

- Extract the invoker, use-point resource checks and task-bound operating context. Complete the
  D1-D5/D7 policy alignment and credential handling. Share normal, approved and manual operations.
- Persist ordered transcript checkpoints, correlate `ask` and approval decisions, add bounded
  result retrieval and stable compaction boundaries. Extract prompt assembly and unify defaults.
- **Exit:** current restrictions apply after waiting. A scheduled task never inherits a chat
  override. Restart a mixed text/parallel-tool/question turn and compare the next model request.
  Verify result ownership and native host paths on Windows, macOS and Linux.

### Phase 3 - P1: prove orchestration on the shared core

- Resolve agent/team targets and strategies server-side. Implement Nango's direct, synchronous,
  background and bounded parallel delegation. Add one leader-led team using the existing team
  definition, structured steps, true outcomes, cancellation and evidence-based synthesis.
- **Exit:** run the release-readiness scenario from section 6, including concurrency one, failed
  member, approval, restart and a second chat turn. Nango remains the contact, no slots are held
  while waiting, and the final answer agrees with the task tree. Compare against direct ReAct.

### Phase 4 - P1: complete always-on delivery and multi-client operation

- Finish durable notification and follow-up delivery, reconnect catch-up, two-identity validation
  and configurable remote deadlines. Then add one opt-in continuation rule and a bounded secretary
  digest. Extend asynchronous handles one provider at a time. Leave heartbeat off by default.
- **Exit:** close every client, finish work offline, reconnect elsewhere and see each outstanding
  decision and result once. Duplicated inputs, idle boards and notification-only events spend no
  model tokens. A repeated trigger cannot produce an unbounded chain. Shared deployment remains
  gated on real identity separation.

### Phase 5 - P2: validate with applications, then expand

- Run one scheduled suite containing MCP verification, agent evaluation and a browser case.
  Save a self-contained report and reopen it from another client. Add bounded Code-Mode and
  richer artifacts next. Expand team strategies, memory, desktop packaging and voice by demand.
- **Exit:** interrupt and resume the workflow; task history, evidence, verdict and artifact agree.
  No application introduces its own scheduler, approval path or recovery engine. Before release,
  run the repository format, type, lint, UI build, unit, integration and relevant E2E gates on
  supported Node and validate platform-specific behavior natively.
