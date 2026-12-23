# File-First Agents, Prompt Assembly, Supervisor Orchestration & Teams

> **Scope**: File-first Agent definitions & roles (`~/NangoSpace/agents/*.md`), cache-friendly modular Prompt Assembly, Supervisor intent routing / decomposition / multi-paradigm orchestration over the 7 micro-kernel primitives, and pluggable leader-led Agent Teams (`~/NangoSpace/teams/*.yaml`, P4).  
> **Related Specs**: [Orchestration Primitives](../02-kernel/orchestration.md) · [External Executors & A2A](../03-protocols/executors-and-a2a.md) · [Skills & KB](./skills-and-kb.md) · [Shared State & Co-Editing](./shared-state-coediting.md)

---

## 1. File-First Agent Definitions & Roles (`~/NangoSpace/agents/*.md`)

Every built-in agent is a plain Markdown file with YAML frontmatter (hot-reloaded atomically by `WorkspaceManager`, Git-friendly, and co-editable via the left panel):

```markdown
---
id: data-analyst
name: Data Analyst
role: specialist                         # supervisor | specialist | tester | evaluator
description: "Queries SQL data sources, runs Python analysis in sandbox, and builds refreshable charts."
credentialRef: "team-openai"             # Logical name for Git portability across local/team hosts
model: "gpt-4.1"
defaultStrategy: react                   # react | supervisor | plan_execute | router
approvalMode: auto                       # auto | never
toolDiscoveryMode: direct                # direct | smart
sharedStateEnabled: true
mcpServers: ["searxng"]
toolGroups: ["web-research"]
skills: ["prod-db-health"]
kbCollections: ["project-arch"]
dataSources: ["prod_pg", "vertica_dw"]
sshHosts: []
sandboxEnabled: true
---

You are a pragmatic data analyst. Always inspect table schemas before writing SQL...
```

### Four Canonical Agent Roles
| Role | Responsibility | Automatic Runtime Wiring |
|---|---|---|
| **`supervisor`** | Default primary entry point (*Nango*): intent recognition, task decomposition, sync/async/parallel delegation, tracking, and synthesis | Mounts orchestration tools (`spawn`, `spawnBatch`, `handoff`, `update_plan`, `ask`, `wait_for_join`, task status/cancel/retry) + `## Available Agents` catalog; `sharedStateEnabled` defaults `true` |
| **`specialist`** | Default domain agent (data analyst, ops helper, researcher) | Mounts only explicitly bound MCP servers/groups, Skills, KB, DataSources, SSH, Sandbox, and Local FS |
| **`tester`** | Autonomous QA Copilot (SDET) | Auto-mounts the 12 testing lifecycle tools (zero delete tool); `sharedStateEnabled` defaults `true` |
| **`evaluator`** | Optional judge persona & model binding | Provides model/decision-model config and optional rubric tone to Layer 2 tool-less `generateObject` Judge |

---

## 2. Cache-Friendly Modular Prompt Assembly (`PromptComposer`)

Each subsystem owns its own prompt block formatter (no monolithic string builder). `PromptComposer` assembles blocks in strict **static-first, dynamic-last** order to maximize LLM Prompt Cache hit rates:

```mermaid
flowchart TD
    B1["1. Stable Prefix (Cached)<br/>Safety & Error Policy · Agent systemPrompt"] --> B2["2. Static Capability Blocks (Mounted Only If Bound)<br/>Skills L1 · KB L1 · DataSources · SSH Hosts · Canvas/A2UI Rules"]
    B2 --> B3["3. Shared State Static Draft Contracts<br/>(Only when sharedStateEnabled)"]
    B3 --> B4["4. Frozen Session Memory Snapshot<br/>(Loaded once at session start; mid-session writes keep cache warm)"]
    B4 --> B5["5. Supervisor Agent Catalog (Supervisor Only)<br/>Unified Built-In + Discovered External Agents (A2A/AG-UI/REST/CLI)"]
    B5 --> B6["6. Per-Turn Dynamic Tail<br/>Active Workspace Context (Read-Only) · Strategy Directive · Handoff/Compaction Summary"]
```

**Key Invariants**:
- **Zero Always-On Inbox Tax**: Normal turns carry zero inbox instructions; only when unread `inbox` rows trigger a wake does `agent-loop.ts` synthesize a `read_inbox` tool call/result wrapped by `formatInboxAsData()`.
- **Frozen Session Memory Snapshot**: `PromptComposer` loads per-user `~/NangoSpace/users/<ctx.userId>/USER.md` alongside shared `~/NangoSpace/memory/MEMORY.md` once at session start.
- **Unified Agent Catalog (`## Available Agents`)**: Automatically merges local `agents/*.md` and discovered external agents (`DiscoveredExternalAgent` with A2A skills and descriptions) so Supervisor routes seamlessly across built-in and remote agents.

---

## 3. Supervisor Orchestration & Multi-Paradigm Strategies

All orchestration patterns compose the **7 orthogonal kernel primitives** (`spawn`/`spawnBatch`, `join`, `send`, `handoff`, `waitFor`, `updatePlan`, `ask`) without modifying `packages/kernel`:

| Pattern | Strategy / Primitives | When Supervisor Chooses It |
|---|---|---|
| **Direct Answer** | `react` (single `runAgentLoop`) | Simple Q&A, quick lookups, or direct edits on the currently open editor |
| **Sync Delegation** | `spawn` + await result in tool call | Short, focused specialist subtask where Supervisor preserves persona continuity and synthesizes the final reply |
| **Async Background** | `spawn(deliveryMode: "continue")` | Long-running research, remote A2A tasks, or batch test suites; returns immediately without blocking chat and wakes Supervisor via `inbox` on completion |
| **Parallel Fan-Out / Join** | `spawnBatch(join_all)` + `waitFor(join_group.completed)` | Multi-source analysis or parallel specialist work; wakes Supervisor **exactly once** when all children reach terminal state |
| **Plan-Execute** | `plan_execute` strategy: Planner → `updatePlan` → `ask(plan_confirm)` → wave-based `spawnBatch` respecting `dependsOn` → reflect real child `done`/`failed` status → bounded Re-plan on failure → synthesize | Complex multi-step projects requiring explicit human plan sign-off and dependency ordering |
| **Runtime Handoff** | `router` → `handoff(targetAgentId, summary)` | Multi-turn deep collaboration with a specialist (e.g., QA Copilot or 1:1 external agent); mutates `session.active_agent_id` in SQLite without UI remounting |

Supervisor also exposes lightweight **task-management tools** (`get_task_status`, `cancel_subtask`, `retry_subtask`) scoped strictly to its own session/descendant tasks.

---

## 4. Leader-Led Agent Teams (`~/NangoSpace/teams/*.yaml`, P4 Low Priority)

Teams are a **higher-order organizational wrapper** over existing built-in and external agents—implemented purely as pluggable `OrchestrationStrategy` modules registered on `BuiltinExecutor` (zero kernel changes):

```yaml
# ~/NangoSpace/teams/tech-rfc-panel.yaml
id: tech-rfc-panel
name: "Architecture Research & Review Panel"
leader: supervisor
topology: research_review                # supervisor | sequential | research_review | debate
maxConcurrency: 3
maxRounds: 3
members:
  - agentId: researcher-a
    role: "Option A Advocate / Researcher"
  - agentId: researcher-b
    role: "Option B Advocate / Researcher"
  - agentId: security-reviewer
    role: "Critical Reviewer"
```

### Supported Team Topologies (P4)
1. **`research_review` (Parallel Research + Peer Review)**: Leader runs `spawnBatch` for independent research → `join_all` → cross-distributes outputs for peer review → Leader synthesizes and selects the best option.
2. **`debate` (Structured Pro/Con Debate)**: Bounded by `maxRounds` (e.g. 3); Leader alternates `spawn`/`send` turns between opposing stances → Leader produces a structured comparison and recommendation.

> **Priority Discipline**: P1–P3 focus on making Supervisor's 6 core orchestration modes and wave-aware `plan_execute` (with real status tracking & bounded Re-plan) rock-solid. Team `research_review` and `debate` strategies are deferred to P4 on demand.

---

## 5. Implementation & Verification Checklist (P2 / P4)

1. **P2 (Prompt Composer & Production Strategies)**:
   - Extract modular `PromptComposer` in `packages/runtime/src/prompt/composer.ts` enforcing static-first ordering for Prompt Caching.
   - Upgrade `createPlanExecuteStrategy` in [packages/runtime/src/strategies.ts](../../packages/runtime/src/strategies.ts) to respect `PlanStep.dependsOn` execution waves, validate `joinGroupId` ownership, reflect real child `done`/`failed` states, pass agent tools/system prompt in synthesis, and support bounded Re-plan (e.g. max 2 attempts).
   - Add Supervisor subtask management tools (`get_task_status`, `cancel_subtask`, `retry_subtask`) and unified built-in + external `## Available Agents` catalog formatter.
2. **P4 (Agent Teams)**:
   - Implement `research_review` and `debate` `OrchestrationStrategy` plugins driven by `~/NangoSpace/teams/*.yaml`.

### Verification Gate
- **Prompt Caching Prefix test**: Identical static prefix bytes across turns when only `WorkspaceContext` changes; unread `inbox` injects only when present.
- **Wave Plan-Execute test**: Plan with `s1, s2 → s3 (dependsOn: [s1, s2])` executes `s1, s2` in parallel, waits for `join_all`, then spawns `s3`; child failure triggers bounded Re-plan rather than falsely marking `done`.
- **Mixed Delegation test**: Supervisor fans out 1 built-in specialist + 1 mock external A2A agent in one `join_group` and wakes exactly once to synthesize.
