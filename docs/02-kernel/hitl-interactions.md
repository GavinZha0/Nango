# Human-in-the-Loop (HITL) Interactions

All human pauses — risky tool approvals, clarifying questions, structured forms, and plan confirmations — share one durable `interaction` mechanism.

## Flow
1. Either `SecurityGateway` returns `require_approval` (surfaced through AI SDK v7 `toolApproval` as `tool-approval-request`) or a strategy invokes `primitives.ask(...)`.
2. Kernel commits `interaction(status='pending')` (supporting multiple parallel tool approvals per step), `outbox(channel='desktop', payload.userId)`, `run(status='waiting')`, and `task(status='waiting_interaction')` in one SQLite transaction.
3. The active stream and all runtime memory are immediately released. Pending approvals survive arbitrarily long waits and full process restarts (`recoverOnBoot` never clears them).
4. User calls `kernel.resolveInteraction(id, decision, userId)` → enforces `assertInteractionOwner` so teammates cannot approve another user's actions, atomically marks `interaction` resolved, enqueues deduplicated `interaction.resolved` inbox event, sets task back to `queued` once all pending step interactions are resolved, and schedules a new `run` attempt (loading all unapplied resolved interactions directly from SQLite via `ctx.resumeInteractions`).
5. For resumed tool approvals, `runAgentLoop` directly executes the frozen approved tool call with its original arguments (or records a `denied` `tool.result` if rejected) before resuming `streamText`, keeping `tool-call` / `tool-result` pairs balanced for all real LLM APIs.
