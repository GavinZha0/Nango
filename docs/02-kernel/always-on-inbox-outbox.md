# Always-On Runtime: Lanes, Inbox & Outbox

## Per-Session FIFO Lane Scheduler (`LaneScheduler`)
- Tasks belonging to the same `sessionId` execute strictly **serially (FIFO)**, preventing transcript corruption.
- Independent sessions run concurrently up to `maxConcurrentRuns` (default `4`), bounded per user by `maxConcurrentRunsPerUser` (defaults to the global cap). Lanes are served round-robin. The dev server currently passes no overrides, so both caps are `4`; operators of shared servers may raise the global cap while keeping a lower per-user cap so one member's fan-out never starves teammates.

## Event Inbox (`InboxManager`)
- Single inbound path for user steering (`steering` / `steering.message`) and follow-ups (`followup` / `followup.message`), `send` messages, subtask completions (`subtask.completed`), `join_group.completed`, resolved interactions (`interaction.resolved`), async-poller wakes (`trigger`), and `wait_for.timeout`. Heartbeat events and webhooks are planned.
- Enforces `dedupe_key UNIQUE` via `INSERT OR IGNORE`.
- **Event-driven wake**: `enqueue()` re-queues `sleeping` tasks in the same session whose `waitFor` matches (`eventTypes` incl. `*`, `source`, `meta`, and `groupId` vs. `join_group_id`). There is no idle-session auto-wake; follow-ups are started by the kernel after a terminal task when the session is idle.
- **`join_all` single-wake guarantee**: `checkJoinGroupCompletion(groupId)` emits `join_group.completed` with `dedupeKey = "join_completed:<groupId>:<sorted taskId:attempt list>"`, guaranteeing the parent Supervisor wakes **exactly once** per completed attempt set.
- **Zero always-on prompt tax & injection fence**: at run start, `drainUnreadForSession` consumes all unread non-`followup` items; they are injected only when present as a synthetic `read_inbox` tool call/result wrapped by `formatInboxAsData()` with an explicit untrusted-data notice (user `steering.message` items become plain user messages). Mid-run, `prepareStep` drains only `steering`-source items.
- `checkTimeouts()` (1 s kernel tick) enqueues `wait_for.timeout` and re-queues `sleeping` tasks whose `waitFor.timeoutAt` has elapsed.

## Transactional Outbox (`OutboxDispatcher`)
- Outbound notifications are written inside the same SQLite transaction as task/interaction state transitions; the owning user is derived via `task → session.user_id` (no `user_id` column on `outbox`).
- `flush()` (1 s kernel tick) delivers to registered `DeliveryChannel`s with exponential retry backoff (`1000 * 2^attempts` ms, max 3 attempts); rows for unregistered channels stay `pending`. Rows currently target `desktop`, but no channel is registered yet — the UI receives live updates through kernel events over WebSocket. Planned: `desktop`, `webhook`, `slack`, `teams`, `email` channels.
