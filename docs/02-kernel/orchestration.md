# Orchestration Primitives & Strategies

The kernel provides **7 orthogonal primitives** (`packages/kernel/src/primitives.ts`); orchestration patterns compose them without kernel changes. `spawnBatch(specs)` is a convenience that creates all children in one transaction before scheduling any of them (used for fan-out).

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
Registered on `BuiltinExecutor` by the dev server: `react`, `supervisor`, `plan_execute` (unknown strategies fall back to `react`). Only `react` is complete; the others are early/partial implementations.
- **`react`**: single `runAgentLoop`.
- **`supervisor`** (early): `runAgentLoop` augmented with `spawn`, `handoff`, `update_plan`, `ask`, `wait_for_join` tools. This is the only strategy that exposes `ask` to the LLM.
- **`plan_execute`** (early): Planner (`maxSteps` 2) emits a JSON plan → `updatePlan` → `ask(plan_confirm)` → on rejection with feedback, revise (up to 3 plans) else cancel with `plan_rejected` → `spawnBatch` (`join_all`) → `waitFor(join_group.completed)` → synthesize report on single wake.
- **`router`** (early, not registered by the dev server): `createRouterStrategy(classify)` classifies the goal → `handoff` to target agent → continue in `react`.
