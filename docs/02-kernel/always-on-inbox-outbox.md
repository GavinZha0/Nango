# Always-On Runtime: Lanes, Inbox & Outbox

## Per-Session FIFO Lane Scheduler (`LaneScheduler`)
- Tasks belonging to the same `sessionId` execute strictly **serially (FIFO)**, preventing transcript corruption.
- Independent sessions run concurrently up to `maxConcurrentRuns` (default `4`), bounded per user by `maxConcurrentRunsPerUser` (defaults to global cap in local mode; e.g., global `16–32` / per-user `4` in team mode so one member's fan-out never starves teammates).

## Event Inbox (`InboxManager`)
- Single inbound path for user messages, subtask completions, `join_group.completed`, cron/heartbeat events, resolved interactions, and webhooks.
- Enforces `dedupe_key UNIQUE` via `INSERT OR IGNORE`.
- **`join_all` single-wake guarantee**: `checkJoinGroupCompletion(groupId)` emits `join_group.completed` with `dedupeKey = "join_completed:<groupId>"`, guaranteeing parent Supervisor wakes **exactly once**.
- **Zero always-on prompt tax & injection fence**: unread inbox items are injected only when present as a synthetic `read_inbox` tool call/result wrapped by `formatInboxAsData()` with an explicit untrusted-data notice.
- `checkTimeouts()` wakes `sleeping` tasks whose `waitFor.timeoutAt` has elapsed.

## Transactional Outbox (`OutboxDispatcher`)
- Outbound notifications are written inside the same SQLite transaction as task/interaction state transitions and carry `userId` so shared-server delivery targets only the owning user.
- Flushes to registered `DeliveryChannel`s (`desktop` first; `webhook`, `slack`, `teams`, `email` for team/always-on servers) with exponential retry backoff.
