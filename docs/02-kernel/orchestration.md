# Orchestration Primitives & Strategies

The kernel provides **7 orthogonal primitives** (`packages/kernel/src/primitives.ts`); orchestration patterns compose them without kernel changes.

| Primitive | Effect |
|---|---|
| `spawn(spec)` | Create child `task` (optional `joinGroupId`, `deliveryMode`, `workingDir`) and schedule |
| `join(groupId)` | Inspect completion status of all tasks in a `join_group_id` |
| `send(targetTaskId, msg)` | Enqueue steering message into target task's session inbox |
| `handoff(targetAgentId, summary)` | Update `session.active_agent_id` + append `handoff.completed` event (true runtime switch) |
| `waitFor(condition)` | Move task to `sleeping` with `wait_for_json` until matching inbox event or timeout |
| `updatePlan(steps)` | Persist `task.plan_json` and emit `plan.updated` for task board UI |
| `ask(spec)` | Atomically persist `interaction` + `outbox`, pause run (`waiting_interaction`), release memory |

## Built-In Strategies (`packages/runtime/src/strategies.ts`)
- **`react`**: single `runAgentLoop`.
- **`supervisor`**: `runAgentLoop` augmented with `spawn`, `handoff`, `update_plan`, `ask`, `wait_for_join`.
- **`plan_execute`**: Planner emits JSON plan → `updatePlan` → `ask(plan_confirm)` → parallel `spawn(join_all)` → `waitFor(join_group.completed)` → synthesize report on single wake.
- **`router`**: classify goal → `handoff` to target agent → continue in `react`.
