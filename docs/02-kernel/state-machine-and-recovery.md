# State Machine, Checkpoints & Crash Recovery

## Seven Core SQLite Tables & Schema Version
The schema evolves via forward-only `MIGRATIONS` in `packages/kernel/src/db/schema.ts` tracked by `PRAGMA user_version` (currently `user_version = 5`, applied in `BEGIN IMMEDIATE` on `openKernelDb` with zero ORM dependencies; the connection uses WAL, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`). A database whose `user_version` is newer than the code fails fast (the handle is closed and the error says to remove `nango.db`); there is no downgrade or legacy-data path.

## Single-Instance Data Directory Lock
`NangoKernel` acquires an exclusive, OS-released lock on `<dataDir>/daemon.lock` (a SQLite file held with `locking_mode=EXCLUSIVE` for the process lifetime) **before** opening the database, running migrations, or recovery. A second daemon on the same data directory fails with `INVALID_STATE` naming the owner pid/port. `daemon.json` records `{ pid, port, startedAt, dataDir }` (port set via `setDaemonPort`) and is removed on `shutdown()`; the lock itself is released by the OS even on `SIGKILL`. In-memory databases skip the lock.
- `session`: `kind`, `user_id` (default `'local'`, single ownership anchor for equal-rights small-team isolation), `active_agent_id` (runtime Handoff), `state`, `working_dir`, `handoff_summary` / `compaction_summary` / `compacted_before_event_id` (handoff and compaction watermark), `title` / `pinned`; `kind` includes `internal` for sessions that host spawned child tasks (isolated from the parent's chat lane)
- `task`: durable WorkItem across retries (`agent_id`, `executor_kind`, `goal`, `input_json`, `strategy`, `plan_json`, `parent_task_id`, `join_group_id`, `delivery_mode`, `wait_for_json`, `working_dir`, `unattended`, `status`, `outcome_summary`, `error`, `schedule_id`, `wake_receipt_id` (the exact inbox row that woke the task), `approval_mode` / `approval_mode_source`, `client_request_id`); ownership derived via `JOIN session`
- `run`: single execution attempt (`executor_kind`, `agent_id`, `attempt_no`, `step_cursor`, `usage_json`, `status`, `external_ref_json` (remote task handle for external executors))
- `run_event`: append-only normalized event ledger (`UNIQUE(run_id, seq)`, `raw_json` for upstream frames)
- `interaction`: persisted HITL suspension (`approval`, `question`, `form`, `plan_confirm`; `tool_call_id`, `decision_json`, `expires_at`)
- `inbox`: unified deduplicated inbound queue (`dedupe_key UNIQUE`, `unread` / `consumed`)
- `outbox`: transactional outbound notifications with retry backoff (`channel`, `attempts`, `next_retry_at`, `last_error`), a partial-unique `dedupe_key` for idempotent terminal notifications, and `read_at` for the user's notification read state

Auxiliary tables:
- `mcp_tool_history`: per-user MCP Inspector invocation history (args, result, error flag, duration, pinned).
- `schedule_state`: last fire time, last task, and last error per schedule.
- `session_message_fts`: FTS5 trigram index over user/assistant `text.message` text (new rows inserted by `KernelStore.appendRunEvent`).
- `security_audit_event` (v3): guardrail hit/redaction/block records queried by the Guardrails view.
- `audit_log` (v5): authentication and admin/resource audit log (`category`, `action`, actor, target, `outcome`, `ip_address`, `user_agent`, `detail`).

## Task State Transitions
`queued → running → (waiting_interaction | sleeping) → queued → completed | failed | cancelled`; `retryTask()` re-queues only `failed` or `cancelled` tasks.

## Kernel-Owned Terminal Transitions (`finishRun`)
Executors only report a `RunOutcome`; the kernel alone commits durable terminal state through `finishRun()` (`packages/kernel/src/lifecycle.ts`). It is used for completion, errors, cancel, interaction expiry, missing executor, and crash recovery, and runs in ONE SQLite transaction:
- conditional task update (first committed terminal status wins; calls on an already-terminal task are no-ops) and run update; stale outcomes from an older attempt are rejected;
- cancel also cancels pending interactions;
- the terminal `run.finished` / `run.failed` event with computed metrics (when a run is targeted);
- parent delivery: for a `join_all` child, `join_group.completed` is emitted once all children of that parent's group are terminal and wakes the parent only if its `waitFor` matches exactly (`meta.joinGroupId` plus parent); `DeliveryMode` is only `notify | join_all`;
- for `notify` tasks, one outbox row per default notify channel with `dedupe_key = terminal:<taskId>:<attempt>:<channel>`;
- session state recomputed (`busy` / `sleeping` / `idle`).
The caller schedules woken tasks only after commit. A stream that ends without an explicit outcome (and without a confirmed suspension) fails the task with `executor_no_outcome`.

## Atomic Step Checkpoints
`KernelStore.commitStepCheckpoint()` wraps `BEGIN IMMEDIATE ... COMMIT` to write `run_event` rows (the `result` of `tool.result` events larger than 8 KB is externalized into the atomic content-addressed `BlobStore` and replaced by a 400-char preview + `blobRef`), advance `run.step_cursor`, merge token usage, update run status and task fields (`status`, `outcome_summary`, `error`, `plan`, `wait_for`), and insert any `interaction` / `outbox` / `inbox` rows atomically. `tool.call` is persisted immediately before `tool.execute()` runs so a mid-tool crash always leaves an unmatched `tool.call` for boot recovery.

## Graceful Shutdown vs. Crash Recovery
- **Graceful shutdown** (`NangoKernel.shutdown()` → `markGracefulShutdown`): aborts active runs at step boundary and marks runs `interrupted`. It applies the same unknown-effect rule as crash recovery: a run with an unmatched `tool.call` gets `INTERRUPTED_TOOL_RESULT` and its task fails via `finishRun` with `interrupted_unknown_effect` (explicit review, no blind replay); a run at a safe boundary resets its task to `queued`, and the next `NangoKernel.boot()` reschedules all `queued` tasks. Runs with a poll-able external ref go to `sleeping`. Finally the database is closed and the data-dir lock released.
- **Crash recovery** (`recoverOnBoot`): runs `PRAGMA quick_check`, scans residual `running` runs/tasks, backfills any unmatched `tool.call` with `INTERRUPTED_TOOL_RESULT` (**never blindly replays side-effectful tools**), marks runs `crashed` and fails tasks `process_crashed` through `finishRun` (so parent delivery and the deduped outbox commit atomically), fails orphan `running` tasks the same way, resets stuck `busy` sessions to `sleeping` or `idle`, cancels orphan `pending` interactions of terminal tasks, marks overdue interactions `expired`, and heals `waiting_interaction` tasks with nothing pending (`queued` if resolved decisions remain unapplied, else `failed(interaction_expired)`). Other `waiting_interaction` tasks are preserved intact. Finally an idempotent **parent reconciliation** pass wakes `sleeping` parents whose join group (matched exactly by `joinGroupId` and parent) already reached a terminal state before the previous process exited; woken parents are rescheduled by `boot()` (reported as `reconciledParents`).
- **External async runs** (both paths): a `running` run whose `external_ref_json` has `remoteTaskId` + `pollEventType` is not failed; the run and task move to `sleeping` with `waitFor { eventTypes: [pollEventType], meta: { kind, remoteTaskId }, timeoutAt: now + 30 min }` so `AsyncJobPoller` can resume it.
- **Wake receipts**: every inbox-driven wake (`enqueue`, `waitFor` with an already-arrived match, timeout, join) stores the matching inbox row id in `task.wake_receipt_id`. On resume the kernel reads only that receipt as the wake event (never scrapes the session inbox), and `drainUnreadForSession` skips receipts reserved by other non-terminal tasks.
- **Runtime timers**: after boot, a 1 s tick runs `checkTimeouts()` (sleeping-task timeouts), `expirePendingInteractions()`, and `OutboxDispatcher.flush()`.
