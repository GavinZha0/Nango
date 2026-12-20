# Human-in-the-Loop (HITL) Interactions

All human pauses — risky tool approvals, clarifying questions, structured forms, and plan confirmations — share one durable `interaction` mechanism.

## Flow
1. Either `SecurityGateway` returns `require_approval` (surfaced through AI SDK v7 `toolApproval` as `tool-approval-request`) or a strategy invokes `primitives.ask(...)`.
2. Kernel commits `interaction(status='pending')`, `outbox(channel='desktop')`, `run(status='waiting')`, and `task(status='waiting_interaction')` in one SQLite transaction.
3. The active stream and all runtime memory are immediately released. Pending approvals survive arbitrarily long waits and full process restarts (`recoverOnBoot` never clears them).
4. User calls `kernel.resolveInteraction(id, decision)` → marks `interaction` resolved, enqueues deduplicated `interaction.resolved` inbox event, sets task back to `queued`, and schedules a new `run` attempt carrying `resumeInteraction`.
5. For resumed tool approvals, `toolApproval` allows the approved `toolCallId` once without re-suspending (or passes a denial reason back to the model).
