# Unified 3-Tier Testing Platform & QA Copilot

> **Scope**: One unified testing engine (`packages/domains/testing/`) serving **Verification** (MCP tools), **Evaluation** (Agents), and **Web Auto** (UI E2E via `UIAutomationDriver`), featuring file-first suites, immutable compiled plans, variables/functions/testing credentials, cross-case chaining, QuickJS WASM deterministic assertions, tool-less structured LLM & specialized **Decision Model** Judges, unified UI with capability-gated assertion groups, background execution + notifications, and full-lifecycle QA Copilot.  
> **Status**: Planned (P3). Only scaffolding exists: the `testing` credential `serviceType`, the `UIAutomationDriver` interface (`packages/shared/src/extensions.ts`), `role: tester` in the agent schema, and schedule `targetType: test_suite` (rejected at schedule validation and by the target resolver until a suite executor is registered). There is no `packages/domains/testing/`, test tables, tester tools, or testing UI.  
> **Related Specs**: [Shared State & Co-Editing](./shared-state-coediting.md) · [Triggers, Board & Observability](./triggers-board-observability.md) · [Credentials & Auth](../01-architecture/credentials-and-auth.md) · [Canvas, A2UI & Sharing](./canvas-artifacts-sharing.md)

---

## 1. Unified Architecture: One Platform, Three Thin Adapters

V1 maintained three separate runners, result tables, streaming hooks, and assertion controllers. V2 consolidates them into **one engine** with three thin execution adapters and one shared UI shell where category differences are expressed purely via capability flags (`enabled` / `disabled` assertion groups and input editors).

```mermaid
flowchart TD
    Entry["Entry Points:<br/>Playground · Single Case · Suite · Run All · Schedule · QA Copilot"] --> Svc["TestService (Single Pipeline)"]
    Svc --> Comp["Case Compiler<br/>Vars · Built-in Fns · Testing Creds · Cross-Case Refs<br/>→ Immutable CompiledTestPlan"]

    Comp --> Adp{"Execution Adapter"}
    Adp -->|"verification"| A1["McpAdapter (MCP Hub)"]
    Adp -->|"evaluation"| A2["AgentAdapter (NangoKernel / run_event tree)"]
    Adp -->|"web-auto"| A3["UiAutoAdapter (UIAutomationDriver · Exclusive Lock)"]

    A1 & A2 & A3 --> Res["ExecResult<br/>completed(Evidence, targetError?) | infra_error(error)"]
    Res --> Redact["PrivateExecutionContext → PublicExecutionResult<br/>(Earliest SecretRedactor)"]
    Redact --> L1["Layer 1: Deterministic Engine<br/>QuickJS WASM · JSONPath · Ajv LRU · tool_call · metric"]
    L1 -->|"All L1 Pass (or L2 enabled)"| L2["Layer 2: Tool-less Structured Judge<br/>generateObject (General LLM or Local/Online Decision Model)"]
    L1 & L2 --> Verdict["Unified Verdict Reducer → test_run / test_case_result + BlobStore + Outbox"]
```

---

## 2. File-First Suite Hierarchy & Shared UI Model

### 2.1 Filesystem Layout (`~/Nango/space/tests/`)
All three categories follow the exact same folder → suite → ordered case hierarchy:

```text
~/Nango/space/tests/
├── verification/<folder?>/<suite-slug>.suite.yaml
├── evaluation/<folder?>/<suite-slug>.suite.yaml
└── web-auto/<folder?>/<suite-slug>.suite.yaml
```

```yaml
# Example: ~/Nango/space/tests/verification/payments/refund-api.suite.yaml
id: suite_refund_api
category: verification                     # verification | evaluation | web-auto
name: "Refund MCP API Regression"
target:
  mcpServerId: "payments"                  # verification: mcpServerId | evaluation: agentId | web-auto: driverId
judge:
  modelRef: "default_judge"                # Optional: general LLM or local/online specialized decision model
execution:
  caseTimeoutSec: 60
  judgeTimeoutSec: 30
variables:
  baseUrl: { kind: "static", value: "https://staging.internal" }
  testUser: { kind: "credential", credentialRef: "qa-staging-bot", field: "username" }
  testPass: { kind: "credential", credentialRef: "qa-staging-bot", field: "password" }
cases:
  - id: "010_create_order"
    name: "010_create_order"
    enabled: true
    input:
      toolName: "payments_create_order"
      args: { requestId: "{{$uuid}}", ts: "{{$timestamp}}", amount: 100 }
    assertions:
      - { id: "a1", type: "jsonpath", path: "$.orderId", op: "exists" }
      - { id: "a2", type: "js_expression", expr: "output.status === 'CREATED'" }
  - id: "020_refund_order"
    name: "020_refund_order"
    enabled: true
    input:
      toolName: "payments_refund"
      args: { orderId: "{{cases.010.output.orderId}}" }
    assertions:
      - { id: "a1", type: "rule", statement: "Response confirms refund and states processing timeline." }
```

### 2.2 Unified UI via Capability-Gated Assertion Groups
All three pages share one React layout (`FolderTree` → `SuiteList` → `CaseEditor` → `UniversalAssertionsEditor` → `RunHistory`). Each `category` enables or disables assertion groups declaratively:

| Assertion Group | `verification` (MCP) | `evaluation` (Agent) | `web-auto` (UI E2E) |
|---|---|---|---|
| `json_schema` / `jsonpath` / `js_expression` / `text_match` / `metric` | ✅ Enabled | ✅ Enabled | ✅ Enabled |
| `tool_call` (inspects full agent + subtask `run_event` tree) | ⛔ Disabled | ✅ Enabled | ⛔ Disabled |
| `accuracy` / `rule` (Layer 2 binary semantic judgment) | ✅ **Enabled** *(V2 unlock)* | ✅ Enabled | ✅ Enabled |
| `llm_dim` (Layer 2 1–5 quality dimensions) | ⛔ Disabled | ✅ Enabled | Optional |

---

## 3. Compiler, Variables, Built-In Functions & Secret Isolation

1. **Compile Once, Execute Immutable Plan**: Every entry point (Playground, Single Case, Suite, Run All, Schedule, QA Copilot) compiles the suite/case into a frozen `CompiledTestPlan` with stable server-assigned `assertionId` (`a1`, `a2`, ...) and fully interpolated inputs/assertion expectations—eliminating drift between Playground and batch runs.
2. **Built-In Dynamic Functions**:
   - `{{$uuid}}`, `{{$timestamp}}`, `{{$isoTimestamp}}`, `{{$int(min, max)}}`, `{{$randomString(len)}}`, `{{$counter}}`.
3. **Cross-Case References**:
   - Cases execute deterministically in lexicographical order (3-digit prefix convention: `010_*`, `020_*`). Downstream cases reference prior public outputs via `{{cases.010.output.<path>}}`.
4. **Testing-Scoped Credentials & Earliest Redaction**:
   - Credential variables **must** reference credentials with `serviceType === "testing"` (production `llm` / `ssh` / `datasource` / `s3` secrets are rejected at save & compile time).
   - Strictly separate `PrivateExecutionContext` (holds resolved secret values only for the adapter call) from `PublicExecutionResult` (everything stored in SQLite, passed to downstream `cases.*`, shown in UI, or sent to the Judge). `SecretRedactor` scrubs all resolved secret values at the earliest adapter boundary.

---

## 4. Dual-Layer Assertion & Decision-Model Judge Engine

### 4.1 Normalized Adapter Contract (`ExecResult`)
Every adapter returns:
```ts
export type ExecResult =
  | { kind: "completed"; evidence: ExecutionEvidence; targetError?: { code?: string; message: string } }
  | { kind: "infra_error"; error: { code: string; message: string } };
```
- Business errors (`targetError`) can still pass negative test assertions; infrastructure errors (`infra_error`, e.g., MCP offline or driver crash) fail immediately without misleading assertion diffs.
- For `evaluation`, `ExecutionEvidence` reconstructs the full multi-turn and descendant `parent_task_id` `run_event` tree so `tool_call` and Judge assertions see real tool arguments and outcomes.

### 4.2 Layer 1 — Deterministic Assertions (Run First)
- **`js_expression` & Regex**: Executed inside **QuickJS WASM** (shared with Code-Mode Workflows)—per-case isolated context, memory limit, interrupt deadline, no pending-job execution, and strict boolean return (`non-boolean → errored`). Evidence variables live under `output` / `variables` namespaces (variables can never shadow `output`).
- **`json_schema`**: Ajv + `ajv-formats` backed by a bounded LRU cache keyed by normalized schema content hash.
- **`jsonpath`**: Missing path is strictly distinct from `[]`; nested wildcards report empty/non-array branches instead of false-passing.
- **`text_match`**: Supports compiled variable interpolation uniformly.
- **`metric`**: Compares raw elapsed milliseconds (rounded only for UI display).
- **Short-Circuit Rule**: If any Layer 1 assertion fails, Layer 2 Judge calls are skipped by default to save latency and token cost.

### 4.3 Layer 2 — Tool-Less Structured Judge & Pluggable Decision Models
- **Zero-Tool `generateObject` Architecture**: The Judge is **never** dispatched as a tool-bearing Agent (eliminating prompt-injection tool abuse and `submit_evaluation_scores` index drift). It invokes AI SDK `generateObject` with a dynamically compiled Zod schema whose `assertionId` field is constrained to `z.enum(checklistIds)`—guaranteeing exact membership, uniqueness, and completeness.
- **Unified Verdict Semantics**:
  - `accuracy` & `rule`: Binary `pass` / `fail` + concise evidence-grounded reason.
  - `llm_dim`: 1–5 rubric score for quality dimensions (with server-owned rubrics).
- **Pluggable Decision Models (Local & Online)**:
  - `JudgeModelResolver` decouples judgment from general chat models, allowing suites or global settings to route Layer 2 evaluation to **specialized lightweight Decision / Judge models**—either **local** (e.g., JEV / Prometheus / dedicated classifier/judge models via Ollama / llama.cpp / OpenAI-compatible local server) or **online** (hosted decision models or `resolveFastModel()`).
  - Visual/screenshot judgment (for `web-auto`) plugs into the same `JudgeModelResolver` when a vision-capable model is configured.

---

## 5. Execution Modes, Driver Locking, Background Runs & Notifications

- **Four Execution Scopes on One Engine**:
  1. **Single Case / Playground**: Runs via `TestService` (`triggerSource: "playground"`), retaining the latest N runs per case—same DTO and live event stream as batch runs.
  2. **Single Suite**: Asynchronous micro-kernel `task` with live progress on Task Board and per-suite duplicate-run protection.
  3. **Folder / Run All**: Bounded-concurrency fan-out tracking every planned child (`started` / `completed` / `failed-to-start`) and emitting a single aggregate summary on settle.
  4. **Scheduled Regression**: Wired directly to `ScheduleTrigger` (`targetType: "test_suite"`).
- **True Cancellation & Browser Isolation**:
  - `AbortSignal` propagates end-to-end to MCP calls, target Agent runs, `UIAutomationDriver`, and `generateObject` Judge calls.
  - `web-auto` suites bind a dedicated isolated `UIAutomationDriver` (default: dedicated isolated Playwright MCP server not mounted on chat agents) and hold an **in-process exclusive driver lock** for the entire suite/playground run with mandatory session teardown. In shared team mode, concurrent `web-auto` runs queue cleanly with a visible position notice (expandable to a small pooled driver count on demand).
- **Persistence & Notifications**:
  - Lightweight SQLite tables `test_run` (recording `triggered_by` for attribution; regression history is shared across the equal-rights team) and `test_case_result` store immutable plan hashes, verdicts, pass rates, scores, and durations; large outputs/screenshots/DOM snapshots > 8 KB spill to `BlobStore`.
  - Terminal suite/group runs commit a transactional `outbox` notification (Desktop notification + Notification Bell) linking straight to the run report.

---

## 6. Full-Lifecycle QA Copilot (Tester Agent)

An agent with `role: "tester"` auto-mounts 12 lifecycle tools and integrates with [shared-state-coediting.md](./shared-state-coediting.md):

1. **Perceive & Inspect**: Reads the active editor's 3-layer WYSIWYG snapshot (suite, case list, selected case, latest outcome) plus `list_test_suites`, `get_test_suite_details`, `get_test_case_details`, `get_mcp_tool_schema`, `get_agent_spec`, `get_assertion_schema`.
2. **Plan & Batch Generate (Mode B — Autonomous Save)**: Applies Equivalence Partitioning, Boundary Value Analysis, and negative testing; calls `create_test_suite` / `create_test_cases` (max 20 per call) to write YAML files under `~/Nango/space/tests/`—**server hardcodes `enabled: false` on new cases** for human review—and `workspace.updated` refreshes the left tree immediately.
3. **Fine-Tune (Mode A — Draft Co-Editing)**: Uses `propose_page_edit` to stage assertion tweaks on the currently open case with real diff preview and amber Save confirmation.
4. **Execute, Diagnose (RCA), Remediate & Report**: Calls `run_test_case` / `run_test_suite` → `get_test_results(failedOnly: true)` → performs root-cause analysis → patches broken assertions via `update_test_case` → renders a shareable **A2UI Test Report** in **Canvas** (pass rate, trend delta, failure diffs, RCA summary).
5. **Debug-to-Eval Promotion ("Save as Test Case")**: From any live Chat turn or `/trace/:taskId` debugging run, engineers can one-click export the prompt/tool-call trace and expected assertions directly into a `~/Nango/space/tests/` YAML suite—bridging interactive Agent/MCP prototyping with automated regression testing.
6. **Hard Safety Boundary**: **Deleting suites or cases is strictly human-only** (UI / IDE); no delete tool is ever mounted on the Tester Agent.

---

## 7. Implementation & Verification Checklist (P3)

1. **Core Engine (`packages/domains/testing/`)**:
   - `schema.ts` (file-first `.suite.yaml` + unified assertion Zod discriminated union + capability matrix).
   - `compiler.ts` (immutable `CompiledTestPlan`, built-in functions, `serviceType: "testing"` credential resolver, cross-case `cases.*` resolver, `PrivateExecutionContext` / `PublicExecutionResult` split).
   - `assertions/` (QuickJS WASM JS/regex evaluator, Ajv LRU cache, strict JSONPath, `tool_call` tree evaluator, raw-ms metric evaluator).
   - `judge.ts` (tool-less `generateObject` with `z.enum(assertionIds)` + pluggable `JudgeModelResolver` supporting local/online Decision Models such as JEV).
   - `adapters/` (`McpAdapter`, `AgentAdapter`, `UiAutoAdapter` over `UIAutomationDriver` with exclusive driver lock).
   - `service.ts` (single `TestService` for Playground / Single / Suite / Run All / Schedule + `test_run`/`test_case_result` SQLite persistence + `outbox` notifications).
   - `tester-tools.ts` (12 QA Copilot tools, zero delete tool).
2. **UI (`packages/ui`)**:
   - Shared 3-category test workspace shell with capability-gated `UniversalAssertionsEditor`, live run progress, and Canvas A2UI test report rendering.

### First Delivery: MCP Verification as a Non-LLM Task Executor

The first slice proves that a `Task` does not need an `Agent`. It reuses the kernel lifecycle and `ToolInvoker`; it must not introduce its own scheduler, approval path or recovery logic.

- **Shape**: one suite run = one kernel task (`executorKind: "test"`) with the immutable compiled plan in `task.input`. Cases run inside that task; create child tasks only for cases that must be independently scheduled, resumed or cancelled. Every MCP call goes through `ToolInvoker` with origin `test` and the suite's predeclared operations; an unexpected operation stops the case.
- **Records**: case progress, assertions and evidence are `run_event`s; the run's execution status (completed / failed / cancelled) is separate from the suite verdict (pass / fail / error). Infrastructure failure, assertion failure and judge verdict are distinct outcomes. Add query tables only when listing/filtering needs them.
- **Acceptance**: a suite with passing, failing and erroring cases yields the right verdicts with `completed` execution status; killing the daemon mid-suite and restarting continues from the last committed case without re-running completed cases; a scheduled `test_suite` target is accepted once the executor is registered.

### Verification Gate
- **Containment & Security tests**: QuickJS blocks host access, infinite loops, and async promise false-passes; `serviceType !== "testing"` credentials rejected; `PublicExecutionResult` and Judge prompts contain zero leaked secrets.
- **Unification Parity tests**: Playground, Suite Run, and Tester `run_test_case` produce identical `CompiledTestPlan` hashes and verdict structures; `verification` executes both Layer 1 and Layer 2 semantic rules cleanly.
- **Decision Model Judge test**: `JudgeModelResolver` routes to a mocked local/online decision model via `generateObject`, enforces exact `assertionId` coverage, and aborts cleanly on `AbortSignal`.
- **Browser Lock & Cancellation test**: Two concurrent `web-auto` runs serialize on the `UIAutomationDriver` lock; cancelling mid-run aborts active execution and skips remaining cases.
