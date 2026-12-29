# Nango V2 kernel and runtime: implementation plan

- **Date:** 2026-12-28 · **Baseline:** V2 `ea02420` (plus working-tree docs), V1 `de0a601`
- **Status:** Active. This is the **authoritative execution plan** derived from the four reviews below.
- **Audience:** Developers implementing kernel, runtime, harness, gateway and UI changes.

## 0. How this document relates to the reviews

This plan **does not replace** the reviews. It is their **executable conclusion**:

| Document | Role after this plan | When to read it |
| --- | --- | --- |
| **This plan** | Single source for *what* to build, *in which order*, and *how to accept it*. Where a review disagrees with this plan, this plan wins. | Always first. |
| [Consolidated final review](2026-12-28-consolidated-final-review.md) (English) | Primary **design rationale and evidence**: reproductions, contracts, state diagrams, origin matrix. A design reference, **not** a task list. Its destination source tree (§2.2–2.3) and publication map (§8.1) are explicitly not adopted as work items. | When an item below links to it, or you need the reasoning behind a contract. |
| [Runtime-kernel final review](2026-12-28-runtime-kernel-final-review.md) (English) | Short evidence summary for the kernel blockers (terminal delivery, receipts, ownership, shutdown). | Quick background for Phase 1. |
| [Devin review](2026-12-28-architecture-kernel-review-devin.md) (Chinese) | **Owner decisions D1–D7** (binding), H1–H4 / A1–A6 findings, industry comparison for `workingDir`. | Policy questions in Phase 0 and Phase 2. |
| [Calibrated review](2026-12-28-architecture-kernel-review.md) (Chinese) | Appendix B code issues **B1–B14**, Owner decisions **C1–C5**, MCP authorization note (Appendix D), compaction analysis (§8). | Concrete bug details. |

Rules:

1. The reviews are **frozen, dated records**. Do not edit them to track progress; update the status column in this plan instead.
2. When an item ships, update the matching **live doc** under `docs/01-*` … `docs/04-*` in the same commit (AGENTS.md). Live docs describe current behavior; this plan describes pending work.
3. When all phases are done or superseded, mark this plan `Completed` and leave it as history.

Item IDs (`P0-3`, `K-4`, …; open decisions are `Q-*`) are stable; reference them in commit messages and PR titles, e.g.
`fix(kernel): start nested tx only after BEGIN succeeds (P0-1)`.

## 1. Ground rules for implementers

- **No rewrite, no reshuffle.** Create a new file only when it gets a new responsibility (`tools/invoker.ts`, `kernel/src/lifecycle.ts`, `harness/transcript.ts`). Split `store.ts` only where you are already changing it. Do not move files for size or tidiness.
- **One change, one failing scenario.** Every item lands with the smallest test that fails before and passes after. Prefer extending the existing suites (`packages/kernel/tests`, `packages/runtime/tests`, `tests/integration/kernel`) over new harnesses.
- **No compatibility shims** (pre-release). Remove the old path in the same change. **Any destructive reset of local data** (`nango.db`, workspace files) needs the owner's explicit confirmation first.
- **No new infrastructure.** No workflow engine, broker, second database, migration framework, plugin registry or RBAC.
- **Conditional transitions.** Every state change is `UPDATE … WHERE id = ? AND status = ?` and checks affected rows; the first valid committed transition wins, the loser reads the committed state. No compensating transitions.
- **Transactions are short and synchronous.** No network, model or provider calls inside `db.tx()`. Schedule in-memory work only **after** commit.
- **Quality gates** (AGENTS.md): `pnpm format:check`, `typecheck`, `lint`, `build:ui`, `test:unit`, `test:integration`, relevant `test:e2e`, on **Node 26**.

## 2. Decisions in force and decisions still open

**In force** (from the Devin review's Owner decisions D1–D7 and the calibrated review's Appendix C, C1–C5):

| ID | Decision |
| --- | --- |
| D1 / C1 | `host.shell.enabled` defaults to `false`. |
| D2 / C2 | Two risk levels, `low` / `high`. In `auto`: `high` (incl. destructive writes) needs approval; ordinary writes run when attended **and** the agent has `allowWrites`; **unattended writes always need approval**. `critical` and the separate `requiresApproval` flag fold into `riskLevel` (no separate `destructive` boolean field; destructive patterns are inputs to `riskLevel = "high"`). |
| D3 / C3 | A chat may temporarily override `approvalMode` for its own interactive tasks (and their synchronous children) only, persisted on the task row (`task.approval_mode` + provenance), never sticky on the session row. Never for schedules, heartbeats, webhooks or wakes. Layer 1 invariants and explicit `deny` / `policies.yaml` `require_approval` always apply. |
| D4 / D7 | `workingDir` is a user-chosen read/write directory for the session; `authorized_paths` are global roots (`ro`/`rw`); `~/Nango/space` is always allowed; `blockedPaths` and the data dir always win. |
| D5 / C4 | Empty `mcpServers` + `toolGroups` = **no** MCP tools. Wildcard `mcpServers: ["*"]` is forbidden; agents must list allowed MCP servers or tool groups explicitly. |
| D6 / C5 | A clean schema baseline is acceptable, but only after contracts settle and with confirmation (see S-1). Until S-1, use additive `ALTER TABLE` migrations. |

**Resolved open questions (owner confirmed):**

| ID | Question | Decision | Applies to |
| --- | --- | --- | --- |
| Q-1 | Does a chat-level `never` override also bypass operator-configured `require_approval` rules in `policies.yaml`? | **No** for the chat override; keep agent-level behavior. | I-3 |
| Q-2 | Exact AGENTS.md wording for hard rule 3 after D2/D3. | Update together with I-3. | I-3 |
| Q-3 | Shared-server support before the identity gate (G-1) is complete. | Document team servers as unsupported until G-1 passes. | Release |

## 3. Phase overview

| Phase | Priority | Goal | Depends on |
| --- | --- | --- | --- |
| **0. Contain** | P0 | Fix known defects that are small and independent. | — |
| **1. Kernel authority** | P0 | The kernel alone owns durable transitions; no lost, duplicated or misrouted results. | 0 |
| **2. Invocation and continuity** | P0 | One tool-invocation path; the model sees a faithful, bounded history across restarts. | 1 (partly parallel) |
| **G. Shared-deployment gate** | P0 for team servers | Real per-user identity. Runs in parallel; does not block personal use. | — |
| **3. Orchestration** | P1 | Nango delegates (sync, background, parallel, team) on the shared core. | 1, 2 |
| **4. Always-on and multi-client** | P1 | Offline completion, reconnect, catch-up, opt-in proactivity. | 1, 3 |
| **5. Feature migration** | P1–P2 | Rebuild V1 capabilities (testing, artifacts, Code-Mode) on the core. | 2 (5.1 may start after Phase 2) |

Phases describe dependencies, not release trains. Ship each item as a small commit.

---

## Phase 0 — Contain known defects (P0)

| ID | Problem | Where | Change | Test / acceptance | Ref |
| --- | --- | --- | --- | --- | --- |
| P0-1 | `tx()` increments depth before `BEGIN`, and `BEGIN` is outside `try`. After one failed `BEGIN` (e.g. `SQLITE_BUSY`) every later `tx()` runs **without a transaction**. | `kernel/src/db/client.ts` `tx()` | Increment depth only after `BEGIN` succeeds; restore on every exit; reject async callbacks (a returned thenable throws). | Force `BEGIN` to fail once; next `tx()` that throws leaves **zero** rows. | Consolidated §1, §3.1 |
| P0-2 | Shell enabled by default, contrary to AGENTS.md rule 6. | `shared/src/config.ts` `host.shell.enabled` | Default `false`; CLI executor honors the same switch. Update security / local-tools docs. | Fresh config: `run_cmd` not mounted. | D1, B4 |
| P0-3 | MCP: empty scope grants every enabled server. | `domains/mcp-hub/src/index.ts` `listTools`, `shared/src/workspace.ts` | Empty = none; forbid wildcard `"*"` in schema & hub; discover only explicitly granted servers. Check agents under `~/Nango/space/agents/` and tell the owner which ones change. | Empty scope and `"*"` mount nothing and start no `stdio` process; schema rejects `"*"`. | D5, Appendix D |
| P0-4 | Schedules accept `workflow` / `test_suite`, then fail at run time with "No executor registered". | Schedule validation route + `runtime/src/triggers/schedule-trigger.ts` | Reject unregistered target types at create/update time. | API returns 400 for `test_suite` while unregistered. | B9 |
| P0-5 | Every step truncates **all** tool results to 2,000 chars, and the marker claims "full output in BlobStore" when it is not stored there. | `runtime/src/harness/compaction.ts` | Stop trimming fresh/recent tool results when total context is under budget; remove the misleading "full output in BlobStore" marker. Full production-time bounding + BlobStore externalization + `read_tool_output` land once in Phase 2 with `ToolInvoker` (`I-1`/`I-5`) to avoid rework. | A fresh 5,000–10,000-char tool result keeps its tail on the next step; no false BlobStore hint. | Calibrated §8, Consolidated §5 |
| P0-6 | Shutdown closes SSH/MCP/sandbox **before** `kernel.shutdown()`, so draining runs lose their providers; `dev-server.ts` has top-level startup side effects that hinder restart tests. | `runtime/src/dev-server.ts`, `runtime/src/create-runtime.ts` | Extract minimal `createRuntime(opts) → { start, stop, kernel, gateway }` and fix shutdown order: stop triggers and intake → `kernel.shutdown()` (drain) → close providers → close DB. | Graceful stop with an active tool/provider drains before providers close; `createRuntime` starts and stops cleanly in tests. | Consolidated §3.1 |
| P0-7 | Low-cost security items. | Data dir creation; `gateway/routes/credentials.ts` (`/probe`, `/unlock`) | Data dir `0700` (owner-only ACL on Windows where possible); apply the common outbound guard (block metadata IPs and non-HTTP(S) schemes) to `/probe`; `/unlock` verifies the password without issuing a login token. | Unit tests per route. | B13 |
| P0-8 | `maxSteps` default 30 in YAML schema vs 12 in the loop. | `shared/src/workspace.ts`, `runtime/src/harness/agent-loop.ts` | One `DEFAULT_MAX_STEPS = 30` in `@nango/shared`. | Agent without explicit value gets 30. | Calibrated §12 |
| P0-9 | Path test uses Windows paths on POSIX (always fails on macOS/Linux), hides a real overlap rule gap, and `~/Nango/space` (`defaultRoot`) drops out of `allowedRoots` whenever `workingDir` or `authorized_paths` is set (D7); also `workspace.test.ts` watcher test flakes. | `kernel/tests/primitives-security.test.ts`, `kernel/src/security.ts`, `runtime/tests/workspace.test.ts` | Make path semantics injectable (`path.win32` / `path.posix`) in the test; rule: **most specific root wins, and `ro` beats `rw` on overlap**; always include `defaultRoot` (`~/Nango/space`) in `allowedRoots` (D7); diagnose and stabilize `workspace.test.ts` watcher test without weakening assertions. | Test passes on all OSes; nested `ro` denies writes; `space` remains accessible with `workingDir` set; watcher test is deterministic. | Consolidated §1, D7 |
| P0-10 | `plan_execute` marks failed or cancelled child steps as `done`. | `runtime/src/harness/strategies.ts` | Copy the child's real terminal status into the plan step. | A failed child shows `failed` in the plan. | B8 |
| P0-11 | HITL approval resume emits **both** a synthetic `INTERRUPTED_TOOL_RESULT` and the real execution result for the same `toolCallId`. | `runtime/src/harness/agent-loop.ts` `reconstructHistory` | Exclude `toolCallId`s present in `ctx.resumeInteractions` from synthetic interruption backfill during history reconstruction. | Approved call yields exactly **one** tool result in the next model request (no contradictory interruption). | Consolidated §1, §9 |

**Phase 0 exit:** all items green; full unit suite passes on Node 26 (macOS + Linux CI at minimum).

---

## Phase 1 — Make the kernel authoritative (P0)

Background: today task completion is written by the loop or the executor, while parent wake, join, and notifications are handled afterwards in `kernel.ts` `finally` / `handleTaskTerminal`, and crash recovery marks children failed without any delivery. See runtime-kernel review §1 and consolidated §3.

| ID | Change | Details | Test / acceptance |
| --- | --- | --- | --- |
| K-1 | **Single owner per data directory** | Before opening mutable stores, migrating, recovering or starting triggers, acquire an OS-released lock: open `<dataDir>/daemon.lock` as a SQLite DB with `PRAGMA journal_mode=DELETE; PRAGMA locking_mode=EXCLUSIVE` and perform one write; keep the connection open for the process lifetime and release last. Once acquired, atomically write `<dataDir>/daemon.json` (`{ pid, port, startedAt }`) and clean it up on exit so a second instance fails fast with owner info (and desktop can connect to the existing daemon). Do not use a bare PID file. | Integration: second daemon on the same dir exits without changing any row and reports existing owner; after `SIGKILL` of the first, a new daemon acquires the lock. |
| K-2 | **Explicit executor outcome** | `Executor.start` keeps streaming events, but must end with exactly one outcome: `completed`, `failed`, `cancelled`, or a confirmed suspension (`waiting_interaction` / `sleeping` already committed via primitives). `BuiltinExecutor` returns the `StrategyResult` instead of discarding it. A stream that ends without an outcome is an executor error. Remove terminal writes from strategies / `agent-loop` (`finalizeTask`). External adapters map their protocol's final frame. | Strategy returns failure → task `failed` exactly once; stream ending silently → `failed` with `executor_no_outcome`. |
| K-3 | **`finishRun` (new `kernel/src/lifecycle.ts`)** | One idempotent operation used by success, thrown error, cancel, expiry, missing executor and recovery. In **one** transaction: conditional update of run + task (only the current attempt may finish), terminal `run_event`, parent delivery (join check or `continue` inbox receipt), outbox intent with dedupe key `terminal:<taskId>:<attempt>:<channel>`. After commit: schedule woken parents, flush outbox. Delete the duplicate notify path in `finally`. | Throwing executor on a `notify` task yields **one** `task.failed` notification; stale attempt's late outcome is rejected. |
| K-4 | **Join groups scoped to parent and wait** | Group IDs are issued by the kernel (model labels are display only). `spawnBatch` commits children, membership and the parent's `waitFor: { joinGroupId }` in one transaction. On group completion wake the parent **only if** its current `waitFor` names this group. | Parent waiting on B stays asleep when A completes; wakes once when B completes. |
| K-5 | **Wake receipts bound to the task** | When `inbox.enqueue` matches a sleeping task, store the matched inbox id on the task (e.g. `wake_receipt_id`) in the same transaction. On resume, executors read **only** that receipt. Remove "latest unread trigger/cron in the session" selection in `kernel.ts` for external executors. Session-scoped steering / follow-up stays as is. | Two sleeping external tasks in one session receive their own results in reversed order. |
| K-6 | **Boot reconciliation** | After residual-run recovery, route crashed tasks through `finishRun` (so parents are delivered), then scan: completed groups with a sleeping parent, `continue` children whose parent never got a receipt, queued tasks. Must be idempotent (running recovery twice produces no second wake). | Kill the daemon before and after the last child's commit: the parent resumes exactly once in both cases. |
| K-7 | **Unknown effects on both stop paths** | Graceful shutdown applies the same rule as crash: a persisted `tool.call` without a result gets `INTERRUPTED_TOOL_RESULT` and is **not** re-issued automatically; read-only calls may be retried by the model; A2A keeps its remote handle and is inspected, not resubmitted. | Graceful stop after a journaled write call: attempt 2 starts with a backfilled interruption, no second dispatch. |
| K-8 | **`notify` children run in their own internal session** | `kernel/src/primitives.ts` `createChildTask` currently reuses the parent session for `notify`, so background work competes with the user's lane. Always create an internal session; keep `parentTaskId` for the board. | A background child does not block the next chat turn. |
| K-9 | **Notifications actually delivered** | No delivery channel is registered, so outbox rows stay `pending` forever. Register a WS channel in the runtime: push to the owner's live sockets; rows remain readable for offline users; add `read_at`. No sent/seen/read state machine yet. | Finish a `notify` task with no client connected; connect; one notification visible; marking read persists. |

**Phase 1 exit:** a second daemon changes nothing; kill-before/after-final-child resumes the parent once; group A cannot wake B; reversed completions are not swapped; cancel racing a late result produces one terminal state; no duplicate notification; no automatic re-issue of an unknown write.

---

## Phase 2 — One invocation path and faithful model history (P0)

| ID | Change | Details | Test / acceptance |
| --- | --- | --- | --- |
| I-1 | **`tools/invoker.ts`** | One function: resolve the real target (unwrap smart `call_tool`) → evaluate policy with server-owned context (actor, origin, task/run or manual request ID, `workingDir`, attendance) → persist `tool.call` → execute with timeout/cancel → sanitize → persist result or async handle once. Callers: normal SDK execution, approval resume, Inspector MCP route, datasource manual query route. Registry keeps names, metadata and schemas only. Control primitives (`ask`, `spawn`) stay kernel primitives. | Same fixture through agent, resumed-approval and manual origins yields identical policy decisions and one dispatch record each. Manual calls use a real request ID, never a fake task. |
| I-2 | **Path checks at the point of use & D4/D7 hardening** | One path-jail implementation exported by the kernel (resolve, realpath, roots, `ro`/`rw`, blocked paths). `local-fs` imports it instead of its own copy; tools declare which params are paths (or call `ctx.fs.resolve()`), replacing argument-name guessing. Validate `workingDir` on the host (`realpath`, must exist & be a dir, not filesystem root or inside `blockedPaths`; unattended tasks never default to `~`); expand `blockedPaths` (`~/.kube`, `~/.docker`, `~/.config/gh`, `~/.config/gcloud`, `~/.netrc`, `~/.git-credentials`); hard-deny deletion of critical paths (`/`, `~`, `workingDir`, `~/Nango/space`). | Policy check and actual I/O agree for symlink, overlap, read-only, `workingDir` validation, expanded `blockedPaths` and critical-path delete cases. |
| I-3 | **Approval model per D2/D3** (Q-1, Q-2 resolved) | Fold `critical` / `requiresApproval` into two-level `riskLevel: "low" | "high"` (no separate `destructive` boolean; destructive patterns such as MCP `destructiveHint`, delete/overwrite, `rm`/`DROP`/`TRUNCATE`, force push classify as `high`; `run_cmd` is `high` unless matching a small read-only allowlist). Chat override is passed on interactive submission, persisted on the **task row** (`task.approval_mode` + provenance, never sticky on the session row), inherited only by synchronous children, read by the gate from task context, and recorded as an audit event. Chat `never` does not bypass `policies.yaml` `require_approval` or Layer 1 denies. Resume re-checks current hard rules and grants. Update AGENTS.md rule 3. | Chat `never` lets an interactive write run while honoring `policies.yaml` `require_approval`; the same agent on a schedule still suspends; task override survives restart without sticking to future turns. |
| I-4 | **Model transcript checkpoints** | Persist each step's AI SDK `response.messages` as a `step.messages` run event inside the existing step checkpoint transaction (no new table). `harness/transcript.ts` rebuilds history from these, preserving text/reasoning/parallel-call grouping. Order by a consistent key (global insertion order), not `task.created_at`. Approval: the original call receives exactly **one** result (execution or denial). `ask` from a tool call: suspend, then return the answer as that call's deferred result; plain follow-ups stay user messages. | Restart mid-turn with text + two parallel calls (one needs approval): the next model request equals the no-restart request; each call has one result. |
| I-5 | **Token-based context budget, result paging & prompt cache hygiene** | Bound large tool results once at production time in `ToolInvoker` (head + tail preview + BlobStore ref) and add owner-checked `read_tool_output(ref, offset, limit)`. Trigger compaction from previous step's `usage.inputTokens` against the model's context window (fallback: conservative char estimate). Prune oldest consumed tool results to their stored preview first; never split a call from its result; then summarize. Compaction boundary is a transcript event ID, not a message index. Move dynamic `wsCtx` and compaction summaries out of the system prompt into turn messages (extract minimal `harness/prompt-composer.ts`) so prompt caching stays intact. | A 200 KB result yields preview + ref and `read_tool_output` returns the remainder; a long session stays under the window with recent results intact; system prompt prefix stays stable across turns. |
| I-6 | **Credential and secret handling** | Credential lookup scoped by `serviceType` for SSH / datasource; redact known secret values from streamed text, run events and logs. | Wrong-type credential name fails; a secret echoed by a tool is redacted in the stored event. |

**Phase 2 exit:** restrictions apply after a wait; a scheduled task never inherits a chat override; mixed text/parallel/approval/question turn replays identically after restart; Windows/macOS/Linux path checks agree (CI matrix or manual native run before release).

---

## Gate G — Shared-deployment identity (P0 for team servers, parallel)

`runtime/src/gateway/auth.ts` `verifyTokenIdentity` returns `DEFAULT_USER_ID` for every verified token, so per-user isolation of sessions, credentials, memory and analytics slots does **not** hold on a shared server today.

| ID | Change | Acceptance |
| --- | --- | --- |
| G-1 | Per-user accounts and tokens; `verifyTokenIdentity` returns the real `userId`; HTTP and WS scope sessions, tasks, interactions, notifications and personal credentials by it. Equal rights, no RBAC. | Two users over HTTP + WS: shared assets visible to both; each sees only own sessions, tasks, pending decisions, notifications, personal credentials and `USER.md`. |
| G-2 | Long-lived bearer tokens are not placed in WS URLs. | Token passed via header/subprotocol or short-lived ticket. |

Until G passes, live docs state that shared team servers are not yet supported (Q-3).

---

## Phase 3 — Orchestration on the shared core (P1)

V1 reference for user experience only (do not port code): `Nango-v1/src/lib/runner/supervisor-tools.server.ts` (`delegate_to_agent`, sync and background modes). Contracts: consolidated §6.

| ID | Change | Details | Acceptance |
| --- | --- | --- | --- |
| O-1a | **Server-side target and strategy resolution** | At submission resolve agent/team, executor, strategy (honor the agent YAML `strategy`), working dir and parent link. No silent fallback to `react`; unknown strategy is an error. Delete the unused `router` strategy (Supervisor covers routing). Reject unsupported targets before accepting work. | Agent with `strategy: plan_execute` runs plan-execute from chat and from a schedule. |
| O-2a | **Nango delegation** | Modes: direct answer; **sync** (one child, durable wait, parent's slot released even with concurrency 1, same parent resumes and answers); **background notify** (task reference returned immediately, notification on completion, no model turn); **background synthesis** (parent sleeps for that child while new chat turns proceed); **bounded parallel** (one `spawnBatch`, wait for the exact group). Children get a brief (goal, constraints, expected result, evidence refs), not the parent transcript or credentials. Small code-level limits: depth, active children per root, rounds; no self-recursion. | See exit tests. |
| O-3a | **Minimal plan-execute** | Structured step list with stable IDs and optional dependencies; reject unknown refs and cycles; dispatch ready steps; synthesis runs with the intended agent's context and reads child outcomes from the task tree. No re-planning engine yet. | Failed step stays failed and is reported in the synthesis. |
| O-4a | **Leader-led team** | Use the existing team definition (`shared/src/workspace.ts`). Nango creates one team child; the leader assigns member children and returns one accountable report. Members keep their own tools/strategies; no union of member grants. | Team result plus a visible member evidence tree. |
| O-5a | **Strategy comparison data** | Record strategy id/version, tokens, duration, tool count and interventions on run events. No experiment framework. | Same brief under direct ReAct vs delegation is comparable from run events. |

**Phase 3 exit** (three focused integration tests instead of one large scenario):
1. Sync delegation with global concurrency 1: parent releases its slot, child runs, parent answers; a second chat turn works meanwhile.
2. Parallel group with one failed member: synthesis reports the failure; parent is not marked successful because the report completed.
3. Member asks the user → daemon restart → answer from another client: the member resumes once; cancelling the root instead cancels pending descendants and their interaction.

---

## Phase 4 — Always-on and multiple clients (P1)

| ID | Change | Acceptance |
| --- | --- | --- |
| A-1 | **Reconnect catch-up:** on subscribe, the server returns a snapshot (board, pending interactions, session) plus the last committed event sequence; the client requests events after it; merge by stable event/interaction IDs. The UI keeps selection per runtime and user (stop clearing the conversation on connect, `ui/src/hooks/useNangoChat.ts`). Full cursor/buffer protocol from consolidated §7 only if this proves insufficient. | Close all clients, let work finish, reconnect elsewhere: each result and pending decision appears once. |
| A-2 | **Submission dedupe:** client request ID on `run.start`; same ID returns the same task. | A retried submit after a dropped ack creates one task. |
| A-3 | **Remote deadlines:** separate poll interval, wait expiry and job deadline for A2A; on wake-by-timeout query the remote and re-sleep if still running; cancel only per the job's policy. | A slow remote job is not cancelled at the first timeout. |
| A-4 | **One opt-in proactive rule:** an explicitly enabled rule (`proactive.enabled`, `proactive.event_types`) wired into `createRuntime()` creates one deduplicated unattended task from selected unhandled events, injecting payloads via `formatInboxAsData()`, with frequency/cost caps and no self-triggering. Heartbeat stays off by default. *(Secretary digest deferred until Secretary agent lands.)* | Notification-only events and an idle board spend zero tokens; a repeated trigger cannot chain unboundedly. |

---

## Phase 5 — Feature migration from V1 (P1–P2)

Re-implement, do not copy. No feature may bring its own scheduler, approval path or recovery logic; all actions go through I-1, all lifecycle through Phase 1.

| ID | Feature | Shape on V2 | V1 lesson |
| --- | --- | --- | --- |
| F-1 | **MCP Verification** (may start right after Phase 2, parallel to Phase 3) | First **non-LLM task executor**: suite = one task with an immutable plan in `task.input`; cases as child tasks only when they must be independently resumable/cancellable; assertions and evidence as run events; execution status separate from verdict; tool calls via invoker with origin `test`. | V1 `verification/runner-mcp.ts`, `evaluation/eval-runner.ts` and `web-auto/runner-mcp.ts` each had their own lifecycle and storage — unify. |
| F-2 | **Artifacts** | File or blob + a small runtime index (id, session/task, kind, ref, title, provenance). Keep V1's distinction: *showing* a result ≠ *saving* a snapshot. Blobs are storage, not the catalog. | V1 `artifacts/save-artifact.ts` vs `save-snapshot.ts`. |
| F-3 | **Agent Eval and Web Auto** | Additional case adapters in the same suite executor; evaluator is tool-less by default and returns a verdict, not a run status. | Separate orchestrators in V1. |
| F-4 | **Code-Mode** | Bounded scripts in the sandbox; brokered operations through the invoker with a predeclared allowlist; stop on an unapproved action; durable steps only where restart matters. | Do not serialize VM stacks or replay unknown effects. |
| F-5 | On demand | Voice (edge adapter → normal `run.start`), web search via MCP, trace view over `run_event`, desktop packaging (`createRuntime()` extraction happens here if a second launcher needs it). | — |

**Phase 5 exit:** a scheduled suite (MCP verification + one agent eval + one browser case) is interrupted and resumed; task history, evidence, verdict and saved report agree and reopen from another client.

---

## 6. Not adopted or deferred (and why)

| Review proposal | Decision | Reason |
| --- | --- | --- |
| Destination source tree with ~20 new files (consolidated §2.2–2.3), separate `store/` slices, `projections/`, `execution-barrier.ts`, `dispatch.ts` | Not a work item. Only P0-6, K-3, I-1, I-4, I-5 create files (`create-runtime.ts`, `lifecycle.ts`, `invoker.ts`, `transcript.ts`, `prompt-composer.ts`). | File moves fix no defect and cause churn; split when touched. |
| Full durable-identity table (command IDs, attempt numbers, wait generations, plan revisions, delivery identities; consolidated §3.2) | Partially: stale-attempt check (K-3), group IDs (K-4), receipts (K-5), request ID (A-2). | Remaining identities serve remote-idempotency cases that do not exist yet. |
| Four-way unknown-effect classification with handle inspection and provider idempotency keys | Minimal rule in K-7; handle inspection only for A2A. | Only A2A has remote handles today. |
| Separate `llm.messages` table (calibrated §3) | `step.messages` event in the existing checkpoint (I-4). | One ledger, no second store. |
| Per-runtime/user/session cursor with snapshot-watermark buffering (consolidated §7) | Simplified A-1 first. | No multi-user traffic until Gate G. |
| Outbox sent/seen/read state machine and multiple sinks | Deferred; K-9 adds WS push + `read_at`. | Delivery does not work at all yet; get the basic path right first. |
| Full plan validation, waves and bounded re-planning | O-3a minimal subset. | plan-execute is early; validate when it is used. |
| Moving domain tables out of the kernel; merging migrations into one baseline | Deferred (S-1). | Low value now; do it once schemas settle, with owner confirmation. |
| Idle-session auto-wake, heartbeat on by default, mandatory wait timeouts | Not adopted; A-4 opt-in only. | An unread message is not permission to spend tokens; timeouts do not repair joins. |
| 10 diagrams, publication map, four-part change statement per commit | Not adopted. | Each commit carries its failing scenario; live docs are updated when behavior ships. |
| Three-OS native validation per phase | Before release only; CI on Node 26 per change. | Cost vs team size. |
| Supervisor-first release-readiness T0–T3 as a single test | Split into three Phase 3 tests. | Lower maintenance, same coverage. |

**S-1 (Done):** merged migrations v1–v13 into a single clean v1 baseline (`CURRENT_SCHEMA_VERSION = 1`) with fail-fast rejection of mismatched higher `user_version` DBs and reset local test `nango.db` / `auth.json` / `blobs/`.

## 7. Traceability (review finding → plan item)

| Review finding | Plan item |
| --- | --- |
| Consolidated §1 tx depth; calibrated / Devin transaction notes | P0-1 |
| B4, D1 shell default | P0-2 |
| B3, D5, Appendix D MCP scope | P0-3 |
| B9 schedule targets | P0-4 |
| B2, calibrated §8, Devin §2.5, B11 compaction / blob | P0-5, I-5 |
| Consolidated §3.1 shutdown order | P0-6 |
| B13 security items | P0-7, I-6 |
| Calibrated §12 `maxSteps` | P0-8 |
| Path test, D4/D7, H3, B12 | P0-9, I-2 |
| B8 plan-execute | P0-10, O-3a |
| Runtime-kernel §1, H4, A1, consolidated §3 | K-1 … K-7 |
| `notify` child lane (consolidated §6) | K-8 |
| B1 outbox never delivered | K-9 |
| A2, calibrated §1, consolidated §4 | I-1 |
| H2, D2, D3, B5, B6, C2, C3 approval | I-3 |
| Calibrated §3–4, consolidated §5, runtime-kernel §3 | I-4 |
| Consolidated §7 identity (`DEFAULT_USER_ID`) | G-1, G-2 |
| B7, A4, consolidated §6 | O-1a … O-5a |
| B10, consolidated §7 | A-3 |
| Calibrated §5, consolidated §7 always-on | A-1, A-2, A-4 |
| Calibrated §14, consolidated §8 | F-1 … F-5 |
| Calibrated §9–10, C5, D6 | S-1 |

## 8. Status

Update this table as items ship (commit hash or PR link).

| Phase | Items | Status |
| --- | --- | --- |
| 0 | P0-1 … P0-11 | Done (22ce98a) |
| 1 | K-1 … K-9 | Done (79375b2) |
| 2 | I-1 … I-6 | Done (d1ac5b0, b3aa15a, 141351c; review hardening complete) |
| G | G-1, G-2 | Done (1387f85) |
| S-1 | Schema baseline squash | Done (293c60c) |
| 3 | O-1a, O-2a, O-3a, O-5a | Done (1332380, f31890f; review hardening complete) |
| 3 | O-4a | Not started |
| 4 | A-1 … A-4 | Done (301026e, fa2fd06; A-4 wired into daemon, Secretary digest deferred) |
| 5 | F-1 … F-5 | Not started |
