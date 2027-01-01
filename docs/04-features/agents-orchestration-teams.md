# File-First Agents, Prompt Assembly, Supervisor Orchestration & Teams

> **Scope**: File-first Agent definitions & roles (`~/Nango/space/agents/*.md`), cache-friendly modular Prompt Assembly, Supervisor intent routing / decomposition / multi-paradigm orchestration over the 7 micro-kernel primitives, and pluggable leader-led Agent Teams (`~/Nango/space/teams/*.yaml`, P4).  
> **Status**: Implemented — file-first agents, `react` / `supervisor` / `plan_execute` strategies (Supervisor delegation modes, DAG-wave Plan-Execute, run metrics), server-side target/strategy resolver, system prompt assembly in `resolveSystem` (`packages/runtime/src/create-runtime.ts`) with a minimal `composePrompt` (stable system prefix + per-turn context, `harness/prompt-composer.ts`), external agent catalog for the Supervisor, team file loading & UI listing. Planned — full block-ordered `PromptComposer`, built-in agent catalog, bounded Plan-Execute Re-plan, task-management tools, role-based auto-wiring (`tester`/`evaluator`), and leader-led team execution (O-4a, not implemented).  
> **Related Specs**: [Orchestration Primitives](../02-kernel/orchestration.md) · [External Executors & A2A](../03-protocols/executors-and-a2a.md) · [Skills & KB](./skills-and-kb.md) · [Shared State & Co-Editing](./shared-state-coediting.md)

---

## 1. File-First Agent Definitions & Roles (`~/Nango/space/agents/*.md`)

Every built-in agent is a plain Markdown file with YAML frontmatter validated by `AgentDefinitionSchema` (`packages/shared/src/workspace.ts`), hot-reloaded by `WorkspaceManager`, and editable from the left panel (the Markdown body becomes `systemPrompt`; a missing `id` falls back to the file name):

```markdown
---
id: data-analyst
name: Data Analyst
role: specialist                         # specialist (default) | supervisor | secretary | evaluator | tester
description: "Queries SQL data sources, runs Python analysis in sandbox, and builds refreshable charts."
provider: openai                         # optional; resolved with credentialId via the credentials vault
credentialId: "team-openai"
model: "gpt-4.1"
strategy: react                          # react (default) | supervisor | plan_execute
temperature: 0.3                         # default 0.3
maxSteps: 30                             # default 30 (max 200)
toolTimeoutSec: 60                       # default 60 (10–600)
allowWrites: false                       # default false
approvalMode: auto                       # auto (default) | never
toolDiscoveryMode: direct                # direct (default) | smart
memoryScope: shared                      # optional: shared | per_agent
allowedTools: []                         # optional allow/deny filters
deniedTools: []
mcpServers: ["searxng"]
toolGroups: ["web-research"]
skills: ["prod-db-health"]
kbs: ["project-arch"]
dataSources: ["prod_pg", "analytics_mysql"]
sshHosts: []
a2ui: true                               # planned: mounts render_a2ui + A2UI catalog prompt (Canvas)
---

You are a pragmatic data analyst. Always inspect table schemas before writing SQL...
```

The chat input toolbar also offers a temporary per-session approval-mode override (sent with `run.start`), which never modifies the agent file.

### Canonical Agent Roles
| Role | Responsibility | Runtime Wiring |
|---|---|---|
| **`supervisor`** | Default primary entry point (*Nango*): intent recognition, task decomposition, sync/async/parallel delegation, tracking, and synthesis | Gets the external agent catalog in its system prompt (also when `agentId === "supervisor"`). Orchestration tools (`delegate`, `delegate_parallel`, `handoff`, `update_plan`, `ask`) are mounted by the `supervisor` **strategy**, not by the role. Planned: task status/cancel/retry tools and a unified built-in + external catalog |
| **`specialist`** | Default domain agent (data analyst, ops helper, researcher) | Mounts only explicitly bound MCP servers/groups, Skills, KBs, DataSources, SSH hosts, plus default Local FS, Sandbox, Memory, and Schedule tools |
| **`secretary`** | Accepted by the schema | No dedicated wiring yet |
| **`tester`** | Autonomous QA Copilot (SDET) | Planned: auto-mount the testing lifecycle tools (see [Testing Platform](./testing-platform.md)); no dedicated wiring yet |
| **`evaluator`** | Optional judge persona & model binding | Planned: model/rubric binding for the Layer 2 tool-less Judge; no dedicated wiring yet |

---

## 2. Cache-Friendly Modular Prompt Assembly

Each subsystem owns its own prompt block formatter (no monolithic string builder). Today `resolveSystem` in `packages/runtime/src/create-runtime.ts` concatenates the blocks in this order, skipping empty ones:

1. Agent `systemPrompt` (Markdown body).
2. Frozen cross-session memory snapshot (`MemoryStore.getFrozenSnapshot`).
3. Bound Skills catalog (`formatAvailableSkillsPrompt`, `packages/runtime/src/skills/provider.ts`).
4. Bound KBs (`formatAvailableKbsPrompt`, `packages/runtime/src/kb/provider.ts`).
5. Bound SSH hosts (`formatAvailableSshHostsPrompt`, `packages/domains/ssh/src/provider.ts`).
6. Bound DataSources (`formatAvailableDataSourcesPrompt`, `packages/domains/datasource/src/provider.ts`).
7. External agent catalog — Supervisor only (`externalHub.formatCatalogPrompt()`, `packages/domains/executors/src/hub.ts`).
8. User display name (`User's preferred name: …`).
9. `## Active Workspace Context (read-only)` — JSON of the client's current editor context.

`runAgentLoop` then appends `## Handoff Summary` (`session.handoff_summary`) and `## Earlier Context Summary` (`session.compaction_summary`) when present.

Planned target (`PromptComposer`): strict **static-first, dynamic-last** ordering to maximize LLM Prompt Cache hit rates:

```mermaid
flowchart TD
    B1["1. Stable Prefix (Cached)<br/>Safety & Error Policy · Agent systemPrompt"] --> B2["2. Static Capability Blocks (Mounted Only If Bound)<br/>Skills L1 · KB L1 · DataSources · SSH Hosts · Canvas/A2UI Rules"]
    B2 --> B3["3. Shared State Static Draft Contracts<br/>(Planned)"]
    B3 --> B4["4. Frozen Session Memory Snapshot<br/>(Loaded once per session; mid-session writes keep cache warm)"]
    B4 --> B5["5. Supervisor Agent Catalog (Supervisor Only)<br/>Built-In (planned) + Discovered External Agents (A2A/AG-UI/REST/CLI)"]
    B5 --> B6["6. Per-Turn Dynamic Tail<br/>Active Workspace Context (Read-Only) · Handoff/Compaction Summary"]
```

**Key Invariants**:
- **Zero Always-On Inbox Tax**: Normal turns carry zero inbox instructions; only when unread `inbox` rows trigger a wake does `agent-loop.ts` synthesize a `read_inbox` tool call/result wrapped by `formatInboxAsData()`.
- **Frozen Session Memory Snapshot**: `MemoryStore` loads per-user `~/Nango/space/users/<ctx.userId>/USER.md` alongside shared `~/Nango/space/memory/MEMORY.md` (or `memory/agents/<agentId>.md`) once per session and caches it.
- **Agent Catalog (`## Available Agents`)**: Today only discovered external agents are listed, under `## Available External Agents` (`formatCatalogPrompt`). Planned: merge local `agents/*.md` into the same catalog so Supervisor routes seamlessly across built-in and remote agents.

---

## 3. Supervisor Orchestration & Multi-Paradigm Strategies

Registered strategies on `BuiltinExecutor`: `react`, `supervisor`, `plan_execute` (`packages/runtime/src/harness/strategies.ts`). The task strategy is resolved server-side by `resolveSubmissionTarget` (`packages/runtime/src/harness/target-resolver.ts`): the chat `run.start` strategy if given, else the active agent's `strategy` (default `react`); unknown strategies are rejected. There is no `router` strategy. Terminal `run.completed` / `run.failed` events carry `RunMetrics` (duration, tokens, tool calls, interventions, child tasks).

All orchestration patterns compose the **7 orthogonal kernel primitives** (`spawn`/`spawnBatch`, `join`, `send`, `handoff`, `waitFor`, `updatePlan`, `ask`) without modifying `packages/kernel`:

| Pattern | Strategy / Primitives | When Supervisor Chooses It |
|---|---|---|
| **Direct Answer** | `react` (single `runAgentLoop`) | Simple Q&A, quick lookups, or direct edits on the currently open editor |
| **Sync Delegation** | `delegate(mode: "sync")`: atomic child spawn + parent sleep, outcome injected on wake | Short, focused specialist subtask where Supervisor preserves persona continuity and synthesizes the final reply |
| **Async Background** | `delegate(mode: "async")` (unattended `notify` child, returns immediately and notifies on completion) | Long-running research, remote A2A tasks, or batch test suites |
| **Parallel Fan-Out / Join** | `delegate_parallel(tasks)` (one `spawnBatch` join group with a kernel-issued id, max 8) | Multi-source analysis or parallel specialist work; wakes Supervisor **exactly once** when all children reach terminal state |
| **Plan-Execute** | `plan_execute` strategy: Planner calls `submit_plan` (Zod-validated steps) → `updatePlan` → `ask(plan_confirm)` (rejection with feedback revises the plan, up to 3 times) → `validatePlanDag` (unique ids, known deps, no cycles) → ready-wave `spawnBatch` honoring `dependsOn` (prerequisite outcomes passed into dependent goals) → sleep → reconcile real child `done`/`failed`/`skipped` on each wake (failed deps skip dependents) → synthesize from the task tree; the task ends `failed` if any step failed. Planned: bounded Re-plan on failure | Complex multi-step projects requiring explicit human plan sign-off |
| **Runtime Handoff** | `handoff(targetAgentId, summary)` tool | Multi-turn deep collaboration with a specialist (e.g., QA Copilot or 1:1 external agent); mutates `session.active_agent_id` and `session.handoff_summary` in SQLite without UI remounting |

Supervisor guards: delegation depth ≤ 3, ≤ 8 active descendants per root task, ≤ 6 delegation rounds, no self-delegation; children receive only a structured brief, never the parent transcript.

Planned: lightweight **task-management tools** (`get_task_status`, `cancel_subtask`, `retry_subtask`) scoped strictly to the Supervisor's own session/descendant tasks.

---

## 4. Leader-Led Agent Teams (`~/Nango/space/teams/*.yaml`, P4 Low Priority)

Implemented today: `teams/*.yaml|*.yml` files are parsed by `TeamDefinitionSchema` and listed in the UI. `resolveSubmissionTarget` can resolve a `team` target, but only to its lead agent running `mode` as a plain strategy; **leader-led team execution (member delegation, `maxConcurrentRuns`, topologies) is planned and not implemented (O-4a)**, and neither chat nor schedules expose a team target yet. Current schema:

```yaml
# ~/Nango/space/teams/tech-rfc-panel.yaml
id: tech-rfc-panel
name: "Architecture Research & Review Panel"
description: "Parallel research and peer review"
mode: supervisor                         # supervisor (default) | plan_execute
leadAgentId: supervisor
memberAgentIds: [researcher-a, researcher-b, security-reviewer]
maxConcurrentRuns: 4                     # default 4 (max 16)
```

Planned: teams become a **higher-order organizational wrapper** over existing built-in and external agents—implemented purely as pluggable `OrchestrationStrategy` modules registered on `BuiltinExecutor` (zero kernel changes), with per-member roles, `maxRounds`, and these topologies:

### Next Delivery: Leader-Led Team Execution (O-4a)

Scope: one `team` target executed by its lead; no new kernel primitive and no new topology.

- **Shape**: Nango (or a schedule) submits one team child task resolved by `resolveSubmissionTarget`; the lead runs its own strategy and assigns members through the existing `delegate` / `delegate_parallel` path (kernel-issued join group, delegation limits, member targets restricted to `memberAgentIds`). Members keep their own tools, strategies and grants; there is no union of member capabilities. `maxConcurrentRuns` caps active member tasks.
- **Outcome**: the lead returns one accountable report built from persisted member outcomes. Execution status (task `completed` / `failed`), the domain verdict, and member evidence stay separate: a completed report may contain failed members, but must never claim a failed member succeeded.
- **Acceptance test** (one integration test): a team with three members where one fails and one asks the user a question; restart the daemon while the question is pending; answer from another client. Expected: the asking member resumes once, the failed member stays failed, the lead's report lists the gap, Nango remains the only conversational contact, and cancelling the root cancels pending member tasks and interactions.

### Planned Team Topologies (P4)
1. **`research_review` (Parallel Research + Peer Review)**: Leader runs `spawnBatch` for independent research → `join_all` → cross-distributes outputs for peer review → Leader synthesizes and selects the best option.
2. **`debate` (Structured Pro/Con Debate)**: Bounded by `maxRounds` (e.g. 3); Leader alternates `spawn`/`send` turns between opposing stances → Leader produces a structured comparison and recommendation.

> **Priority Discipline**: Supervisor's core orchestration modes and wave-aware `plan_execute` are implemented; bounded Re-plan is still planned. Team `research_review` and `debate` strategies are deferred to P4 on demand.

---

## 5. Implementation & Verification Checklist (P2 / P4)

1. **P2 (Prompt Composer & Production Strategies)** — planned:
   - Grow the minimal `composePrompt` (`harness/prompt-composer.ts`) into the block-ordered `PromptComposer` above, keeping static-first ordering for Prompt Caching.
   - Add bounded Re-plan (e.g. max 2 attempts) to `createPlanExecuteStrategy` in [packages/runtime/src/harness/strategies.ts](../../packages/runtime/src/harness/strategies.ts); DAG waves and real child-status reflection are done (synthesis runs without agent tools).
   - Add Supervisor subtask management tools (`get_task_status`, `cancel_subtask`, `retry_subtask`) scoped to owned descendants, and a unified built-in + external `## Available Agents` catalog formatter. Raw `spawn` / join-group tools stay unexposed to the model.
2. **P4 (Agent Teams)** — planned:
   - Implement `research_review` and `debate` `OrchestrationStrategy` plugins driven by `~/Nango/space/teams/*.yaml`.

### Verification Gate
- **Prompt Caching Prefix test**: Identical static prefix bytes across turns when only `WorkspaceContext` changes; unread `inbox` injects only when present.
- **Wave Plan-Execute test**: Plan with `s1, s2 → s3 (dependsOn: [s1, s2])` executes `s1, s2` in parallel, waits for the join group, then spawns `s3`; child failure skips dependents and fails the task honestly (bounded Re-plan planned).
- **Mixed Delegation test**: Supervisor fans out 1 built-in specialist + 1 mock external A2A agent in one `join_group` and wakes exactly once to synthesize.
