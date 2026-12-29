# ADR-0006: Durable Execution Contracts & Approval Policy

- **Status**: Accepted
- **Date**: 2026-12-29

## Context
The 2026-12-28 architecture review of V2 found that the kernel's primitives were sound but several durable transitions had more than one writer: terminal state, parent delivery and notifications could diverge; a wake could deliver another task's event; a second daemon could "recover" a live one; an approved call could reach the model with two contradictory results; and the chat approval override never reached the final gate. The owner also settled a set of product and security policies during that review. The review rationale is kept in [`reviews/2026-12-28-consolidated-final-review.md`](../reviews/2026-12-28-consolidated-final-review.md) (frozen); this ADR records what remains binding.

## Decision

### Execution contracts
1. **Single owner per data directory.** The daemon holds an OS-released exclusive SQLite lock on `<dataDir>/daemon.lock` before opening stores, migrating, recovering or starting triggers, and releases it only after providers are closed.
2. **The kernel is the only writer of durable transitions.** Executors report an explicit outcome (`completed` / `failed` / `cancelled`, or a suspension already committed through primitives); a stream that ends without one fails with `executor_no_outcome`. Claiming a queued task, creating its run and marking the session busy happen in one transaction.
3. **One terminal operation.** `finishRun` commits task/run status, the terminal event, parent delivery and deduplicated notification intents in one transaction for success, error, cancel, expiry, missing executor and recovery. Transitions are conditional updates; the first committed one wins and stale attempts are rejected. In-memory scheduling happens only after commit.
4. **Exact routing of results.** Join group ids are kernel-issued; a parent wakes only when its own `waitFor` names that group. A wake stores the matched inbox id on the task and the resumed run reads only that receipt. Interaction decisions reach their task only through `resumeInteractions`, never through the session inbox. Delivery modes are `notify` and `join_all`.
5. **No blind replay.** `tool.call` is persisted before execution. On crash and on graceful shutdown alike, an unmatched call receives an interrupted result and the task waits for an explicit decision; remote pollable handles are inspected, not resubmitted.
6. **One invocation path.** Agent calls, approval resumes and manual Inspector calls go through `ToolInvoker` with server-owned context (actor, origin, task or manual request, `workingDir`, attendance). Layer 1 checks are re-evaluated after any wait. Path access uses the kernel `PathJail` both at policy time and at the actual I/O.
7. **Faithful model history.** Each step's response messages are checkpointed as `step.messages` (with that step's `inputTokens`); an approved or asked call yields exactly one tool result. Large tool outputs are bounded once at production time with an owner-checked `read_tool_output` reference. Compaction is driven by real token usage, falling back to a conservative window-derived char budget only when no usage exists.
8. **Server-side target resolution.** Chat, follow-ups, schedules, delegation and proactive rules resolve agent, executor, strategy and approval defaults through `resolveSubmissionTarget`; unknown agents or strategies are rejected, never silently replaced.

### Policies (owner decisions)
| Topic | Decision |
| --- | --- |
| Host shell | `host.shell.enabled` defaults to `false`. |
| Risk & approval | Two risk levels, `low` / `high`. Under `auto`: `high` calls (including destructive writes), unattended writes and writes without `allowWrites` require approval. Agent-level `approvalMode: "never"` skips prompts; Layer 1 invariants and explicit `deny` rules always apply. |
| Chat override | A chat owner may override `approvalMode` for interactive tasks only. It is persisted on the task with its source, inherited only by attended synchronous children, never applied to schedules, wakes or proactive tasks, and still honors operator `require_approval` rules. |
| Directories | `workingDir` is a user-chosen, host-validated read/write directory; `authorized_paths` are global `ro` / `rw` roots; `~/Nango/space` is always allowed; blocked paths and the data directory always win; the most specific root wins and `ro` beats `rw`; critical roots can never be deleted. |
| MCP scope | Agents get only explicitly listed MCP servers or tool groups; empty means none and the `"*"` wildcard is rejected. |
| Identity | Every verified token maps to a real `userId`; roles are limited to `admin` / `member` (user management, shared credentials, server config). Workspace assets remain equal-rights. |
| Proactivity | No idle model wake-ups by default. The single proactive rule is opt-in; event payloads are injected only as fenced untrusted data. |
| Schema | Pre-release databases may be reset with owner confirmation; additive migrations until the next baseline. |

## Consequences
- Restart, cancellation and multi-client behavior are decided by committed rows, so recovery is a reconciliation pass rather than a replay engine.
- New executors and applications (testing, Code-Mode, teams) must report outcomes and route effects through `ToolInvoker`; they may not add their own scheduler, approval path or recovery logic.
- Deliberately deferred until a real trigger appears: a full reconnect cursor/buffer protocol, wait generations and remote idempotency beyond A2A, a narrowed executor journal interface, and sent/seen/read notification states. Explicitly rejected: workflow/graph engines, brokers, a second database, migration frameworks, RBAC beyond `admin` / `member`, and automatic replay of unknown writes.
