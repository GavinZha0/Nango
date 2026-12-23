# State Machine, Checkpoints & Crash Recovery

## Seven Core SQLite Tables & Migrations
Schema versions are tracked via SQLite's built-in `PRAGMA user_version` (`MIGRATIONS` array in `packages/kernel/src/db/schema.ts`, applied transactionally on `openKernelDb` with zero ORM dependencies):
- `session`: `user_id` (v2 migration, default `'local'`, single ownership anchor for equal-rights small-team isolation), `active_agent_id` (runtime Handoff), `state`, `working_dir`, `summary`, queue cursors
- `task`: durable WorkItem across retries (`strategy`, `plan_json`, `parent_task_id`, `join_group_id`, `delivery_mode`, `wait_for_json`, `unattended`, `status`, `outcome_summary`); ownership derived via `JOIN session`
- `run`: single execution attempt (`executor_kind`, `agent_id`, `attempt_no`, `step_cursor`, `usage_json`, `status`)
- `run_event`: append-only normalized event ledger (`UNIQUE(run_id, seq)`)
- `interaction`: persisted HITL suspension (`approval`, `question`, `form`, `plan_confirm`)
- `inbox`: unified deduplicated inbound queue (`dedupe_key UNIQUE`)
- `outbox`: transactional outbound notifications with retry backoff

## Task State Transitions
`queued → running → (waiting_interaction | sleeping) → queued → completed | failed | cancelled`

## Atomic Step Checkpoints
`KernelStore.commitStepCheckpoint()` wraps `BEGIN IMMEDIATE ... COMMIT` to write `run_event` rows (auto-externalizing payloads > 8 KB into atomic content-addressed `BlobStore`), advance `run.step_cursor`, merge token usage, update `task.status`, and insert any `interaction` / `outbox` / `inbox` rows atomically. `tool.call` is persisted immediately before `tool.execute()` runs so a mid-tool crash always leaves an unmatched `tool.call` for boot recovery.

## Graceful Shutdown vs. Crash Recovery
- **Graceful shutdown** (`markGracefulShutdown`): aborts active runs at step boundary, marks runs `interrupted`, resets tasks to `queued`; next `NangoKernel.boot()` automatically reschedules all `queued` tasks for seamless resume.
- **Crash recovery** (`recoverOnBoot`): scans residual `running` runs/tasks, backfills any unmatched `tool.call` with `INTERRUPTED_TOOL_RESULT` (**never blindly replays side-effectful tools**), marks runs `crashed` and tasks `failed(process_crashed)`, resets stuck `busy` sessions to `idle`, and **preserves all `waiting_interaction` tasks intact**.
