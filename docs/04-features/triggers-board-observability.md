# Triggers, Schedule, Task Board, Notifications & Trace Observability

> **Scope**: Unified inbound `Trigger` ecosystem (`ScheduleTrigger`, `HeartbeatTrigger`, future File Watcher / Webhook), results-oriented Task Board UI, transactional `outbox` Notification Center & `DeliveryChannel`s, and local-first `run_event` Trace forensics + redacted structured logs.  
> **Status**: Implemented — `ScheduleTrigger` + schedule tools (`list_schedules`, `create_schedule`, `update_schedule`, `delete_schedule`) and Schedules UI, `AsyncJobPoller` (remote A2A job polling), `schedule_state` table (migration v7), `GET /api/board` + Task Board in the center panel (plan steps, inline approvals, outcome, token totals, Cancel/Retry), transactional `outbox` writes for background/unattended tasks (`ScheduleTrigger`, `ProactiveRuleEngine`, Supervisor async subtasks) with `OutboxDispatcher` retry backoff, in-app WebSocket notification delivery (`desktop` channel registered in `RuntimeGateway`), `GET/POST /api/notifications*` APIs, and Header Notification Bell UI. Planned — `HeartbeatTrigger`, file-watch/webhook triggers, external `DeliveryChannel`s (Electron desktop / Slack / Teams / email / webhook), `/trace/:taskId` view, `get_trace_details`, rolling JSON logs, OTel/Langfuse export.  
> **Related Specs**: [Always-On Inbox & Outbox](../02-kernel/always-on-inbox-outbox.md) · [Long-Running Tasks](../02-kernel/long-running-tasks.md) · [Shared State & Co-Editing](./shared-state-coediting.md)

---

## 1. End-to-End Operational Backbone

All background triggers, task monitoring, user notifications, and execution forensics ride directly on the micro-kernel's 7 core SQLite tables (plus `schedule_state` and `mcp_tool_history`)—eliminating V1's fragmented active-task stores, separate notification tables, and external tracing dependencies.

```mermaid
flowchart LR
    Sched["ScheduleTrigger<br/>(schedules.yaml)"] -->|"dedupeKey"| Inbox["Event Inbox (SQLite)"]
    HB["HeartbeatTrigger<br/>(Quiet Hours aware)"] -->|"dedupeKey"| Inbox
    Ext["File Watcher / Webhook (P4)"] -->|"dedupeKey"| Inbox

    Inbox -->|"formatInboxAsData()<br/>unattended: true"| Kernel["NangoKernel<br/>(task / run / run_event)"]
    Kernel -->|"WS CanonicalEvent"| Board["Task Board UI<br/>(Inline HITL · Cancel · Retry)"]
    Kernel -->|"Single SQLite Tx"| Outbox["Transactional Outbox"]
    Outbox -->|"Desktop / Bell / IM"| Notify["DeliveryChannel + Bell UI"]
    Kernel -->|"run_event + BlobStore"| Trace["Trace Forensics (/trace/:taskId)<br/>+ L1/L2 get_trace_details"]
```

---

## 2. Inbound Triggers (`Trigger` Extension Point)

### 2.1 File-First Schedule Config (`~/Nango/space/config/schedules.yaml`)

Schedules target built-in/external agents (`workflow` / `test_suite` targets are accepted by the schema but rejected with `INVALID_STATE` when fired, since no executor exists; there is no `team` schedule target yet; `workflow` is renamed to `codeflow` when the Codeflow engine lands) using a strictly **cron-free interval model** (`startAt`, optional `intervalValue` + `intervalUnit`, optional `endAt`, and IANA `timezone`):

```yaml
schedules:
  - id: daily-sales-digest
    name: "Daily Sales & Anomaly Digest"
    enabled: true
    targetType: agent                     # agent | workflow | test_suite
    targetId: supervisor
    goal: "Generate the daily sales anomaly summary."
    startAt: "2026-01-31T09:00:00.000Z"
    intervalValue: 1                      # Omit/null for one-shot schedules
    intervalUnit: day                     # minute | hour | day | week | month
    timezone: "Asia/Shanghai"             # IANA timezone (default UTC)
    ownerUserId: "alice"                  # Routes approvals & notifications
```

On each firing `ScheduleTrigger` resolves the target through `resolveSubmissionTarget` (agent strategy, executor kind, and approval mode come from the target agent, not a hardcoded `react`); the task input records `targetType` / `targetId`.

**Post-run actions (planned, schedule-wide)**: the first version only notifies through the outbox on completion or failure. Later, a schedule may declare post-run actions that apply to any target type (for example save the result as an Artifact into a chosen folder, send it by email, or upload it to S3-compatible storage), so codeflows, agents, and test suites share one mechanism.

Agents can manage this file through the `list_schedules` / `create_schedule` / `update_schedule` / `delete_schedule` tools; the Schedules UI (`packages/ui/src/components/schedules/`) edits the same file.

### 2.2 Timezone, Drift & DST Guarantees (Inherited from V1)
- **UTC Internally, Timezone at the Edge**: All internal comparisons, timers, and SQLite timestamps use UTC ISO strings; `timezone` governs only calendar stepping and UI display.
- **Anchor Stepping & Month-End Clamping**: `minute`/`hour` intervals add fixed milliseconds; `day`/`week`/`month` intervals always step from the original `startAt` anchor (`addInterval(startAt, n * value, unit, timezone)`) with month-end clamping (`Jan 31 + 1 month → Feb 28/29`) so schedules never drift.
- **DST-Safe Wall-Clock Reassembly**: Uses cached `Intl.DateTimeFormat` date-parts decomposition with two-pass offset probing across DST transitions so a "9:00 AM local" schedule never shifts by an hour.
- **Atomic Watermark & Overlap Safety**: A lightweight SQLite `schedule_state` table tracks `(schedule_id, last_fired_at, last_task_id, last_error, updated_at)`, while `nextFireAt()` is computed dynamically. Each scheduled firing creates the internal `session`, `task`, and `schedule_state` watermark in a single SQLite transaction before scheduling, skipping overlapping ticks if `last_task_id` is still active and re-arming (`last_fired_at = null`) whenever timing is edited or a schedule is re-enabled.

### 2.3 Heartbeat, File Watcher & Webhook Triggers (Planned)
- **Opt-in proactive rule (wired into daemon, disabled by default)**: `ProactiveRuleEngine` (`packages/runtime/src/triggers/proactive-rule.ts`) runs on a 30 s timer inside `createRuntime()`, controlled by two `settings.yaml` options (`proactive.enabled: false` and `proactive.event_types: "[]"`), targeting `kernel.defaultAgentId` with code-level cooldown (5 min/session) and hourly cap (6/hour). Triggered events are stored in `task.input.inboxEvents` and injected into the agent via `formatInboxAsData()` as untrusted `read_inbox` tool data (never concatenated into `goal`). See [always-on-inbox-outbox.md](../02-kernel/always-on-inbox-outbox.md). There is still no periodic heartbeat.
- **`HeartbeatTrigger` (P2)**: Periodically wakes the always-on Supervisor (e.g., every 15–30 minutes) to review pending checklists or monitored signals. Respects configurable **Quiet Hours** (coalescing non-urgent alerts into a single morning summary).
- **`FileWatchTrigger` & `WebhookTrigger` (P4)**: Emit deduplicated `NewInboxEvent` payloads into `inbox`.
- **Unattended Security Invariant** (implemented for schedules): Every trigger-initiated task runs with `unattended: true` and all inbound payloads are framed by `formatInboxAsData()` as untrusted data. Any `requiresApproval: true` tool call under `auto` mode suspends cleanly to a persisted `interaction` rather than failing or executing silently.

---

## 3. Results-Oriented Task Board

Powered directly by `GET /api/board` (`kernel.getTaskBoard({ userId })`) plus live WebSocket `CanonicalEvent` updates—zero separate state table. Scoped to the authenticated user's tasks (optional `sessionId` filter); each item returns `{ task, runs, pendingInteractions }`. Planned: an optional read-only team tab for shared scheduled runs (there is no `team` mode flag; behavior is configuration-driven).

- **Unified Across All Work**: Built-in agents, external agents, and scheduled jobs appear in one consistent board (Codeflow runs and test suite runs once those land).
- **Card Anatomy**:
  - **Status & Hierarchy**: `queued` / `running` / `waiting_interaction` / `sleeping` / `completed` / `failed` / `cancelled`, with expandable child subtasks (for Supervisor fan-out / Plan-Execute).
  - **Plan Progress**: Renders `task.plan` steps (`pending` / `running` / `done` / `failed`).
  - **Inline "Needs Your Attention"**: Renders pending `interaction` cards directly on the board (approve/deny tool calls or submit A2UI forms without hunting for the chat thread). Today supports tool approvals; A2UI forms are planned.
  - **Outcome & Metrics**: `outcomeSummary` and accumulated token usage; terminal `run.completed` / `run.failed` events also carry `RunMetrics` (`durationMs`, tokens, `toolCallCount`, `interventionCount`, `childTaskCount`, strategy id/version) — not yet rendered on the board. Planned: Canvas/Artifact jump link.
  - **Controls**: **Cancel** (cascades to children & forwards remote cancel), **Retry** (for `failed`/`cancelled` tasks); planned: **Inspect Trace**.

---

## 4. Notification Center & Transactional Outbox

Notifications are written atomically inside the same SQLite transaction as task completion, failure, cancellation, or `interaction` creation (`outbox` table) for **background/unattended tasks only** (`unattended === true` — scheduled jobs, proactive rules, and Supervisor async subtasks; interactive foreground chat turns do not enqueue bell notifications). `OutboxDispatcher.flush()` delivers pending rows with exponential retry backoff (`2^attempts` seconds) to channels registered via `kernel.registerDeliveryChannel()`. `RuntimeGateway` registers the `desktop` channel to push live `{ type: "notification", notification }` WebSocket frames scoped to the task owner.

- **In-App Notification Bell (Implemented, Zero Extra Table)**: The header bell (`NotificationBell.tsx`) loads `GET /api/notifications` on boot, updates incrementally from live WS `notification` frames, supports `POST /api/notifications/:id/read` and `POST /api/notifications/read-all` backed by `outbox.read_at`, navigates to `/tasks/:taskId` on click, and optionally fires a silent browser `Notification` when the tab is hidden.
- **Native Desktop Notifications (Planned with Electron Shell)**: Uses Electron's native `Notification` API (filtered by `userId`); clicking a notification focuses the app window and navigates directly to the relevant Task or pending `interaction`.
- **Webhook & Team IM Channels (P2.5 / P3)**: Because headless Linux team servers have no desktop popup, a lightweight `WebhookDeliveryChannel` ships in **P2.5** and Slack / Teams / Email `DeliveryChannel` plugins ship in **P3**, backed by `AuthResolver` (`serviceType: "notification"`).

---

## 5. Local-First Trace Forensics & Structured Logging

### 5.1 Native Trace View (`/trace/:taskId`, Planned)
Because `run_event` records every step checkpoint (`text.message`, `tool.call`, `tool.result`, `policy.denied`, `interaction.*`, `handoff.completed`, `run.failed`), full observability works **100% locally with zero external SaaS required**:
- Renders an interactive **visual execution tree & latency waterfall** (inspired by VoltOps) built directly from the `task` parent/child hierarchy and `run_event` ledger—showing per-step `durationMs`, `isError`, token usage breakdown, `scriptSha256` audit hashes, and on-demand `BlobStore` payload expansion when clicking any node.
- **AI-Assisted Forensics (L1/L2)**: Opening `/trace/:taskId` injects a compact L1 summary via `WorkspaceContext`; the right-side chatbot calls `get_trace_details(run, role)` on demand to drill into specific failing steps without flooding context.

### 5.2 Structured Logs & Optional External Export (Planned)
- **Local Redacted Logs**: Daemon writes structured JSON rolling logs (`requestId`, `component`, `event`, `outcome`, `durationMs`) under `~/Nango/data/logs/`, filtered through secret redaction (today only `sanitizeExternalOutput` with active vault secrets is applied to tool output).
- **Optional External Tracing (Off by Default)**: Users who want cloud/self-hosted Langfuse or OpenTelemetry dashboards can opt in via `settings.yaml`; failures in external exporters never affect local execution or local Trace views.

---

## 6. Implementation & Verification Checklist (P2 / P4)

1. **P2 (Schedules, Heartbeat, Board & Trace)**:
   - Done: `schedule_state` table (migration v7 in [packages/kernel/src/db/schema.ts](../../packages/kernel/src/db/schema.ts)). Planned: `outbox.read_at` migration.
   - Done: `ScheduleTrigger` (UTC + anchor stepping + month-end clamping + DST probing) in `packages/runtime/src/triggers/`. Planned: `HeartbeatTrigger`.
   - Add `userId`-scoped `GET /api/notifications`, `POST /api/notifications/:id/read`, `GET /api/traces/:taskId` (enforcing `assertTaskOwner`), and server-side `get_trace_details` tool in `RuntimeGateway`.
   - Upgrade Task Board UI with inline HITL resolve cards, plan progress, subtask tree, and `/trace/:taskId` waterfall view.
2. **P2.5 / P3 (Team Notifications)**:
   - Ship lightweight `WebhookDeliveryChannel` in **P2.5** and Slack / Teams / Email `DeliveryChannel`s in **P3**.
3. **P4 (Extended Triggers & External Tracing)**:
   - Add `FileWatchTrigger`, `WebhookTrigger`, and optional OTel/Langfuse exporter.

### Verification Gate
- **Calendar & DST tests**: `Jan 31 + 1 month → Feb 28` (Feb 29 on leap year); DST spring-forward/fall-back preserves wall-clock hour; restart never double-fires the same `dedupeKey`.
- **Unattended Approval test**: Scheduled task hits a `requiresApproval: true` tool → suspends to `waiting_interaction`, writes `outbox` in same tx, and surfaces inline on Task Board + Notification Bell.
- **Trace & Redaction test**: `/trace/:taskId` displays full parent/child run tree, `durationMs`, and `policy.denied`; `~/Nango/data/logs/` contains zero plaintext secrets.
