# State Machine, Checkpoints & Crash Recovery

## Seven Core SQLite Tables & Migrations
Schema versions are tracked via SQLite's built-in `PRAGMA user_version` (8 entries in the `MIGRATIONS` array in `packages/kernel/src/db/schema.ts`, each applied in `BEGIN IMMEDIATE` on `openKernelDb` with zero ORM dependencies; the connection uses WAL, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`):
- `session`: `kind`, `user_id` (v2, default `'local'`, single ownership anchor for equal-rights small-team isolation), `active_agent_id` (runtime Handoff), `state`, `working_dir`, `summary`, `handoff_summary` / `compaction_summary` / `compacted_before_event_id` (v3, handoff and compaction watermark), `title` / `pinned` (v5)
- `task`: durable WorkItem across retries (`agent_id`, `executor_kind`, `goal`, `input_json`, `strategy`, `plan_json`, `parent_task_id`, `join_group_id`, `delivery_mode`, `wait_for_json`, `working_dir`, `unattended`, `status`, `outcome_summary`, `error`, `schedule_id` (v7)); ownership derived via `JOIN session`
- `run`: single execution attempt (`executor_kind`, `agent_id`, `attempt_no`, `step_cursor`, `usage_json`, `status`, `external_ref_json` (v6, remote task handle for external executors))
- `run_event`: append-only normalized event ledger (`UNIQUE(run_id, seq)`, `raw_json` for upstream frames)
- `interaction`: persisted HITL suspension (`approval`, `question`, `form`, `plan_confirm`; `tool_call_id`, `decision_json`, `expires_at`)
- `inbox`: unified deduplicated inbound queue (`dedupe_key UNIQUE`, `unread` / `consumed`)
- `outbox`: transactional outbound notifications with retry backoff (`channel`, `attempts`, `next_retry_at`, `last_error`)

Migration-added auxiliary tables:
- `mcp_tool_history` (v4): per-user MCP Inspector invocation history (args, result, error flag, duration, pinned).
- `schedule_state` (v7): last fire time, last task, and last error per schedule.
- `session_message_fts` (v8): FTS5 trigram index over user/assistant `text.message` text (backfilled on migration; new rows inserted by `KernelStore.appendRunEvent`).

## Task State Transitions
`queued → running → (waiting_interaction | sleeping) → queued → completed | failed | cancelled`; `retryTask()` re-queues only `failed` or `cancelled` tasks.

## Atomic Step Checkpoints
`KernelStore.commitStepCheckpoint()` wraps `BEGIN IMMEDIATE ... COMMIT` to write `run_event` rows (the `result` of `tool.result` events larger than 8 KB is externalized into the atomic content-addressed `BlobStore` and replaced by a 400-char preview + `blobRef`), advance `run.step_cursor`, merge token usage, update run status and task fields (`status`, `outcome_summary`, `error`, `plan`, `wait_for`), and insert any `interaction` / `outbox` / `inbox` rows atomically. `tool.call` is persisted immediately before `tool.execute()` runs so a mid-tool crash always leaves an unmatched `tool.call` for boot recovery.

## Graceful Shutdown vs. Crash Recovery
- **Graceful shutdown** (`NangoKernel.shutdown()` → `markGracefulShutdown`): aborts active runs at step boundary, marks runs `interrupted`, resets tasks to `queued`; next `NangoKernel.boot()` automatically reschedules all `queued` tasks for seamless resume.
- **Crash recovery** (`recoverOnBoot`): runs `PRAGMA quick_check`, scans residual `running` runs/tasks, backfills any unmatched `tool.call` with `INTERRUPTED_TOOL_RESULT` (**never blindly replays side-effectful tools**), marks runs `crashed` and tasks `failed(process_crashed)`, fails orphan `running` tasks, resets stuck `busy` sessions to `sleeping` or `idle`, cancels orphan `pending` interactions of terminal tasks, marks overdue interactions `expired`, and heals `waiting_interaction` tasks with nothing pending (`queued` if resolved decisions remain unapplied, else `failed(interaction_expired)`). Other `waiting_interaction` tasks are preserved intact.
- **External async runs** (both paths): a `running` run whose `external_ref_json` has `remoteTaskId` + `pollEventType` is not failed; the run and task move to `sleeping` with `waitFor { eventTypes: [pollEventType], meta: { kind, remoteTaskId }, timeoutAt: now + 30 min }` so `AsyncJobPoller` can resume it.
- **Runtime timers**: after boot, a 1 s tick runs `checkTimeouts()` (sleeping-task timeouts), `expirePendingInteractions()`, and `OutboxDispatcher.flush()`.
