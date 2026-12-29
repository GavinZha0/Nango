# Orchestration Primitives & Strategies

The kernel provides **7 orthogonal primitives** (`packages/kernel/src/primitives.ts`); orchestration patterns compose them without kernel changes. `spawnBatch(specs)` is a convenience that creates all children in one transaction before scheduling any of them (used for fan-out). With `{ waitForJoin: true, label? }` it also issues a kernel-owned `joinGroupId` for the batch and puts the parent to `sleeping` on `join_group.completed` in the same transaction.

| Primitive | Effect |
|---|---|
| `spawn(spec)` | Create child `task` (optional `agentId`, `joinGroupId`, `deliveryMode` (default `continue`), `executorKind`, `strategy`, `input`, `workingDir`; `unattended` default `true`) and schedule. `notify` children run in the parent session; others get a new internal session owned by the same `userId` |
| `join(groupId)` | Inspect completion status of all tasks in a `join_group_id` |
| `send(targetTaskId, msg)` | Enqueue a `task.message` (source `steering`) into the target task's session inbox; delivered mid-run as untrusted `read_inbox` data |
| `handoff(targetAgentId, summary)` | Update `session.active_agent_id` + `session.handoff_summary` and append `handoff.completed` event (true runtime switch) |
| `waitFor(condition)` | Move task to `sleeping` with `wait_for_json` until matching inbox event or timeout; if a matching unread item already exists, the task is re-queued immediately |
| `updatePlan(steps)` | Persist `task.plan_json` and emit `plan.updated` for task board UI |
| `ask(spec)` | Atomically persist `interaction` + `outbox`, pause run (`waiting_interaction`), release memory |

## Built-In Strategies (`packages/runtime/src/harness/strategies.ts`)
Registered on `BuiltinExecutor` by `createRuntime`: `react`, `supervisor`, `plan_execute`. `TaskStrategy` is `react | plan_execute | supervisor | workflow | external`; there is no `router` strategy. Each strategy has an `id` and `version`; unknown strategies are rejected at submission rather than falling back to `react`.

- **`react`**: single `runAgentLoop`.
- **`supervisor`**: `runAgentLoop` plus orchestration tools. Delegation uses structured briefs (`goal`, `constraints`, `expectedResult`, `evidenceRefs`, `reason`); children never receive the parent transcript.
  - `delegate(mode)`: `sync` and `background_synthesis` atomically `spawnBatch(..., { waitForJoin: true })` one child and sleep the parent; on wake the child outcomes are injected as turn context. `background_notify` spawns a `notify` child and returns immediately.
  - `delegate_parallel`: bounded batch of independent briefs in one join group, parent wakes once.
  - Also `spawn`, `handoff`, `update_plan`, `ask`, `wait_for_join`. This is the only strategy that exposes `ask` to the LLM.
  - Guards (denied as tool errors): max depth 3, max 8 active descendants per root task, max 6 delegation rounds per task, no self-delegation, and the target must resolve through the target resolver.
- **`plan_execute`**: Planner (`maxSteps` 2) emits JSON steps (`id`, `title`, `goal`, `agentId`, `dependsOn`) → `validatePlanDag` (non-empty, unique ids, known dependencies, no cycles) → `updatePlan` → `ask(plan_confirm)` (rejection with feedback revises, up to 3 plans, else cancel with `plan_rejected`) → ready-wave dispatch: every pending step whose dependencies are `done` is spawned in one `spawnBatch({ waitForJoin: true })`, with completed prerequisite outcomes appended to its goal. On each wake the plan is reconciled against the persisted child tasks (`completed`→`done`, `failed`→`failed`, `cancelled`→`skipped`), dependents of failed/skipped steps become `skipped`, and the next wave is dispatched. When nothing is runnable, the parent agent synthesizes from the task tree; if any step failed the task ends `failed` (`Plan failed: step(s) … failed`) while keeping the report as summary. No automatic re-plan.

## Target & Strategy Resolution (`packages/runtime/src/harness/target-resolver.ts`)
`resolveSubmissionTarget` is the single server-side resolver for chat `run.start`, schedule firing, and delegation: it maps a target to `{ agentId, executorKind, strategy, approvalMode, approvalModeSource }`. Built-in agents use `requestedStrategy ?? agent.strategy`; external agents are forced to `external`; `workflow` / `test_suite` targets are rejected with `INVALID_STATE`. A `team` target currently resolves only to the lead agent with `team.mode` as strategy (no member orchestration); a workspace with no agents accepts any id as a bare `react` agent.

## Run Metrics
On terminal outcomes the kernel lifecycle emits `RunMetrics` (`strategyId`, `strategyVersion`, `durationMs`, `tokens`, `toolCallCount`, `interventionCount`, `childTaskCount`) on `run.completed` / `run.failed`. Values default to kernel-computed counts (tool calls from `run_event`, interactions, child tasks, time since task creation) and can be overridden by the strategy via `StrategyResult.metrics`.