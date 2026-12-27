# Triggers, Schedule, Task Board, Notifications & Trace Observability

> **Scope**: Unified inbound `Trigger` ecosystem (`ScheduleTrigger`, `HeartbeatTrigger`, future File Watcher / Webhook), results-oriented Task Board UI, transactional `outbox` Notification Center & `DeliveryChannel`s, and local-first `run_event` Trace forensics + redacted structured logs.  
> **Related Specs**: [Always-On Inbox & Outbox](../02-kernel/always-on-inbox-outbox.md) · [Long-Running Tasks](../02-kernel/long-running-tasks.md) · [Shared State & Co-Editing](./shared-state-coediting.md)

---

## 1. End-to-End Operational Backbone

All background triggers, task monitoring, user notifications, and execution forensics ride directly on the micro-kernel's 7 SQLite tables—eliminating V1's fragmented active-task stores, separate notification tables, and external tracing dependencies.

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

Schedules target built-in/external agents, deterministic workflows, or automated test suites using a strictly **cron-free interval model** (`startAt`, optional `intervalValue` + `intervalUnit`, optional `endAt`, and IANA `timezone`):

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
    timezone: "Asia/Shanghai"             # IANA timezone for calendar stepping & UI display
    ownerUserId: "alice"                  # Routes approvals & notifications
```

### 2.2 Timezone, Drift & DST Guarantees (Inherited from V1)
- **UTC Internally, Timezone at the Edge**: All internal comparisons, timers, and SQLite timestamps use UTC ISO strings; `timezone` governs only calendar stepping and UI display.
- **Anchor Stepping & Month-End Clamping**: `minute`/`hour` intervals add fixed milliseconds; `day`/`week`/`month` intervals always step from the original `startAt` anchor (`addInterval(startAt, n * value, unit, timezone)`) with month-end clamping (`Jan 31 + 1 month → Feb 28/29`) so schedules never drift.
- **DST-Safe Wall-Clock Reassembly**: Uses cached `Intl.DateTimeFormat` date-parts decomposition with two-pass offset probing across DST transitions so a "9:00 AM local" schedule never shifts by an hour.
- **Atomic Watermark & Overlap Safety**: A lightweight SQLite `schedule_state` table tracks `(schedule_id, last_fired_at, last_task_id, last_error, updated_at)`, while `nextFireAt()` is computed dynamically. Each scheduled firing creates the internal `session`, `task`, and `schedule_state` watermark in a single SQLite transaction before scheduling, skipping overlapping ticks if `last_task_id` is still active and re-arming (`last_fired_at = null`) whenever timing is edited or a schedule is re-enabled.

### 2.3 Heartbeat, File Watcher & Webhook Triggers
- **`HeartbeatTrigger` (P2)**: Periodically wakes the always-on Supervisor (e.g., every 15–30 minutes) to review pending checklists or monitored signals. Respects configurable **Quiet Hours** (coalescing non-urgent alerts into a single morning summary).
- **`FileWatchTrigger` & `WebhookTrigger` (P4)**: Emit deduplicated `NewInboxEvent` payloads into `inbox`.
- **Unattended Security Invariant**: Every trigger-initiated task runs with `unattended: true` and all inbound payloads are framed by `formatInboxAsData()` as untrusted data. Any `requiresApproval: true` tool call under `auto` mode suspends cleanly to a persisted `interaction` rather than failing or executing silently.

---

## 3. Results-Oriented Task Board

Powered directly by `GET /api/board` (`kernel.getTaskBoard({ userId })`) plus live WebSocket `CanonicalEvent` updates—zero separate state table. Default view scopes strictly to the authenticated user's tasks; in `team` mode, shared scheduled workflow and regression test runs expose an optional read-only team tab.

- **Unified Across All Work**: Built-in agents, external A2A/AG-UI/REST/CLI agents, Workflow refreshes, scheduled jobs, and test suite runs appear in one consistent board.
- **Card Anatomy**:
  - **Status & Hierarchy**: `queued` / `running` / `waiting_interaction` / `sleeping` / `completed` / `failed` / `cancelled`, with expandable child subtasks (for Supervisor fan-out / Plan-Execute).
  - **Plan Progress**: Renders `task.plan` steps (`pending` / `running` / `done` / `failed`).
  - **Inline "Needs Your Attention"**: Renders pending `interaction` cards directly on the board (approve/deny tool calls or submit A2UI forms without hunting for the chat thread).
  - **Outcome & Metrics**: `outcomeSummary`, direct jump link to Canvas/Artifact, `attemptNo`, wall-clock duration, and accumulated `TokenUsage`.
  - **Controls**: **Cancel** (cascades to children & forwards remote `CancelTask`), **Retry** (for `failed`/`cancelled` tasks), and **Inspect Trace**.

---

## 4. Notification Center & Transactional Outbox

Notifications are written atomically inside the same SQLite transaction as task completion, failure, or `interaction` creation (`outbox` table), and delivered by `OutboxDispatcher` with exponential retry backoff.

- **Desktop Notifications (`DesktopDeliveryChannel`, P1.4/P2)**: Uses Electron's native `Notification` API (filtered by `userId`); clicking a notification focuses the app window and navigates directly to the relevant Task or pending `interaction`.
- **In-App Notification Bell (Zero Extra Table)**: The header bell drawer queries `outbox` scoped by `payload.userId` (adding a nullable `read_at` column on `outbox`)—supporting mark-read, mark-all-read, and filter by pending approvals vs. completed results.
- **Webhook & Team IM Channels (P2.5 / P3)**: Because headless Linux team servers have no desktop popup, a lightweight `WebhookDeliveryChannel` ships in **P2.5** and Slack / Teams / Email `DeliveryChannel` plugins ship in **P3**, backed by `AuthResolver` (`serviceType: "notification"`).

---

## 5. Local-First Trace Forensics & Structured Logging

### 5.1 Native Trace View (`/trace/:taskId`)
Because `run_event` records every step checkpoint (`text.message`, `tool.call`, `tool.result`, `policy.denied`, `interaction.*`, `handoff.completed`, `run.failed`), full observability works **100% locally with zero external SaaS required**:
- Renders an interactive **visual execution tree & latency waterfall** (inspired by VoltOps) built directly from the `task` parent/child hierarchy and `run_event` ledger—showing per-step `durationMs`, `isError`, token usage breakdown, `scriptSha256` audit hashes, and on-demand `BlobStore` payload expansion when clicking any node.
- **AI-Assisted Forensics (L1/L2)**: Opening `/trace/:taskId` injects a compact L1 summary via `WorkspaceContext`; the right-side chatbot calls `get_trace_details(run, role)` on demand to drill into specific failing steps without flooding context.

### 5.2 Structured Logs & Optional External Export
- **Local Redacted Logs**: Daemon writes structured JSON rolling logs (`requestId`, `component`, `event`, `outcome`, `durationMs`) under `~/.nango/logs/`, filtered through global `SecretRedactor`.
- **Optional External Tracing (Off by Default)**: Users who want cloud/self-hosted Langfuse or OpenTelemetry dashboards can opt in via `settings.yaml`; failures in external exporters never affect local execution or local Trace views.

---

## 6. Implementation & Verification Checklist (P2 / P4)

1. **P2 (Schedules, Heartbeat, Board & Trace)**:
   - Add `schedule_state` table + `outbox.read_at` migration (`MIGRATIONS` v3+ in [packages/kernel/src/db/schema.ts](../../packages/kernel/src/db/schema.ts); v2 is `session.user_id`).
   - Implement `ScheduleTrigger` (UTC + anchor stepping + month-end clamping + DST probing) and `HeartbeatTrigger` in `packages/runtime/src/triggers/`.
   - Add `userId`-scoped `GET /api/notifications`, `POST /api/notifications/:id/read`, `GET /api/traces/:taskId` (enforcing `assertTaskOwner`), and server-side `get_trace_details` tool in `RuntimeGateway`.
   - Upgrade Task Board UI with inline HITL resolve cards, plan progress, subtask tree, and `/trace/:taskId` waterfall view.
2. **P2.5 / P3 (Team Notifications)**:
   - Ship lightweight `WebhookDeliveryChannel` in **P2.5** and Slack / Teams / Email `DeliveryChannel`s in **P3**.
3. **P4 (Extended Triggers & External Tracing)**:
   - Add `FileWatchTrigger`, `WebhookTrigger`, and optional OTel/Langfuse exporter.

### Verification Gate
- **Calendar & DST tests**: `Jan 31 + 1 month → Feb 28` (Feb 29 on leap year); DST spring-forward/fall-back preserves wall-clock hour; restart never double-fires the same `dedupeKey`.
- **Unattended Approval test**: Scheduled task hits a `requiresApproval: true` tool → suspends to `waiting_interaction`, writes `outbox` in same tx, and surfaces inline on Task Board + Notification Bell.
- **Trace & Redaction test**: `/trace/:taskId` displays full parent/child run tree, `durationMs`, and `policy.denied`; `~/.nango/logs/` contains zero plaintext secrets.
