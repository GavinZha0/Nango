# Unified 3-Tier Testing Platform

> **Scope**: One testing engine (`packages/domains/testing/`) for **Verification** (MCP tools, including REST APIs imported from OpenAPI as MCP), **Evaluation** (internal and external agents), and **Web Auto** (browser E2E through `UIAutomationDriver`). The three modules share case storage, variables, credentials, the assertion engine, scoring, execution scopes, the UI shell, background tasks, and notifications. Test runs only execute predefined cases and assertions and record results; analysis, reports, and case maintenance happen afterwards through agents (§6).  
> **Status**: Planned (P3). Only scaffolding exists: the `testing` credential `serviceType`, the `UIAutomationDriver` interface (`packages/shared/src/extensions.ts`), `role: tester` in the agent schema, and schedule `targetType: test_suite` (rejected at schedule validation and by the target resolver until a suite executor is registered). There is no `packages/domains/testing/`, test tables, tester tools, or testing UI.  
> **Related Specs**: [Shared State & Co-Editing](./shared-state-coediting.md) · [Triggers, Board & Observability](./triggers-board-observability.md) · [Credentials & Auth](../01-architecture/credentials-and-auth.md) · [Canvas, A2UI & Sharing](./canvas-artifacts-sharing.md)

---

## 0. Decisions (2026-12-31)

| Topic | Decision |
|---|---|
| Engine | One engine, three thin adapters. Delivery order: shared engine + MCP Verification → Agent Eval → Web Auto → simulated users, experiments, human review → red teaming. |
| Two phases | **Execution**: the test engine runs predefined cases and assertions and records results. No assistant agent takes part (the only model calls are `llm` / `model` assertions and, in Eval, the agent under test). No triage, reports, or repair during a run. **After the run**: a user in chat, or a scheduled agent task, asks an agent to analyse results, attribute failures, write reports, and propose case fixes. |
| Verification scope | MCP only. External REST APIs enter Nango as MCP servers through the MCP Hub OpenAPI provider, so there is no separate HTTP adapter. |
| Hierarchy | **Testbed → folder → suite → case.** A testbed is a named environment (variables, credential refs, target overrides) chosen at run time. Folders give grouping of any depth; tags give cross-cutting selection (`smoke`, `regression`). No extra "test group" level. |
| Case storage | One `.suite.yaml` per suite with all its cases; testbeds in `tests/testbeds/*.testbed.yaml`. Long Web Auto scripts live in a sibling `.spec.ts` file referenced by `scriptFile`. |
| Case IDs and order | Case IDs are integers unique within a suite, numbered with gaps (`10`, `20`, `30`) so cases can be inserted. Cases run in ID order by default; references use the number (`{{cases.10.output.orderId}}`). A case that references a failed, errored or blocked case is marked `blocked` and not executed. |
| Parallelism | Suites are independent and run in parallel with bounded concurrency during folder or run-all runs. Inside a suite, cases run in order unless the suite sets `execution.parallel: true`, which the compiler rejects when any case references `cases.*`. Eval suites usually set it. |
| Assertions | Three grader kinds: `code` (deterministic), `llm` (LLM judge), `model` (decision model). Both judge kinds answer the same **bounded questions** (`check` / `scale` / `choice`), so a suite can switch backends without rewriting cases. |
| Scoring | Every assertion returns `{ pass, score 0–1, threshold, reason, grader }`. Binary checks score 0 or 1. A case passes when all its required assertions pass; suites report pass rate, mean scores, and pass^k for repeated trials. |
| Assertion references | Assertions read `input` (the compiled case input), `output`, `trajectory`, `metrics`, `variables`, and prior public outputs via `cases.<id>`. `{{input.x}}` works in expected values as in V1. |
| Failure attribution | Not part of execution. Runs record only outcome states (`passed` / `failed` / `errored` / `blocked` / `skipped`) and, for `errored`, whether the adapter reported an infrastructure error. Attribution (`test_defect` / `product_defect` / `environment` / `flaky` / `judge_error`) is done after the run by an agent during analysis or report generation and confirmed by a human. |
| Evaluation target | Any agent ID. Eval submits messages through the same `kernel.submitTask` entry as chat; `resolveSubmissionTarget` picks the builtin or external executor (A2A / REST / CLI / AG-UI), so the test engine never talks to executors directly. Tools are real, not mocked. |
| Evaluation inputs | Single turn and scripted multi-turn first; an LLM simulated user (persona, goal, stop condition, max turns) later. `repeat: k` runs a case k times for pass^k. |
| Web Auto engine | The Playwright library in a daemon-managed worker pool, headless by default, one BrowserContext per case. No self-healing. Other engines plug in later behind `UIAutomationDriver`. |
| Web Auto cases | A case has an `intent`, natural-language `steps`, and/or a `script`. Runs only execute cases that have a script; scripts are saved by a human, so they run directly on the host without a separate enable switch. Turning intents or steps into a script is a chat task, not a test-engine feature (§6.2). |
| Reports | Test pages own run history and case details. Reports and analyses are produced after runs by agents as A2UI in Canvas via `render_a2ui` and can be saved as Artifacts. |
| Data-driven cases | With Agent Eval: a suite-level `dataset` (CSV or dataset ref) expands one case template into many inputs. |
| Debug-to-test | First from the MCP debugger (`mcp_tool_history`); chat-turn → Eval case arrives with Agent Eval. |

V1 lessons carried over: V1 had three independent runners with their own tables, judges, and streaming; cancellation did not stop in-flight work; batch fan-out was unbounded; JS assertions ran in-process; the Eval judge was a tool-bearing agent (`submit_evaluation_scores`) with eight fixed dimensions that saw incomplete evidence; Web Auto required users to add a Playwright MCP server by hand.

---

## 1. Unified Architecture: One Platform, Three Thin Adapters

```mermaid
flowchart TD
    Entry["Entry Points:<br/>Single Case Debug · Suite · Folder / Run All · Schedule · Agent tool run_test_*"] --> Svc["TestService (single pipeline)"]
    Svc --> Comp["Case Compiler<br/>Testbed · Vars · Built-in Fns · Testing Creds · Cross-Case Refs<br/>→ Immutable CompiledTestPlan"]

    Comp --> Adp{"Execution Adapter"}
    Adp -->|"verification"| A1["McpAdapter (ToolInvoker → MCP Hub)"]
    Adp -->|"evaluation"| A2["AgentAdapter (kernel.submitTask → any executor)"]
    Adp -->|"web-auto"| A3["UiAutoAdapter (UIAutomationDriver: Playwright worker pool)"]

    A1 & A2 & A3 --> Res["ExecResult<br/>completed(Evidence, targetError?) | infra_error(error)"]
    Res --> Redact["PrivateExecutionContext → PublicExecutionResult<br/>(earliest SecretRedactor)"]
    Redact --> L1["code graders<br/>QuickJS · JSONPath · Ajv · trajectory · metric"]
    L1 --> L2["llm / model graders<br/>bounded questions, tool-less generateObject or decision model"]
    L1 & L2 --> Verdict["Verdict reducer → test_run / test_case_result + BlobStore + outbox"]
    Verdict -.->|"after the run, separate phase"| Triage["Agent in chat or scheduled task:<br/>analysis · attribution · report · case fixes"]
```

Evidence has one shape for all three categories:

| Field | Verification | Evaluation | Web Auto |
|---|---|---|---|
| `input` | Compiled tool name and args | Compiled turns | Compiled script / steps and variables |
| `output` | Tool result (`content`, `structuredContent`) | Final agent answer per turn | Script return value |
| `trajectory` | The single call | Turns, tool calls and results, subtasks (from the `run_event` tree; external agents expose what their protocol reports) | Page actions, URLs, console errors |
| `artifacts` | — | — | Screenshots, Playwright trace, DOM snapshot |
| `metrics` | Latency | Latency, tokens, cost, steps, turns | Duration, step count |

---

## 2. Hierarchy, Files & Shared UI

### 2.1 Filesystem Layout (`~/Nango/space/tests/`)

```text
~/Nango/space/tests/
├── testbeds/<name>.testbed.yaml
├── verification/<folder…>/<suite-slug>.suite.yaml
├── evaluation/<folder…>/<suite-slug>.suite.yaml
└── web-auto/<folder…>/<suite-slug>.suite.yaml   (+ <suite-slug>.<caseId>.spec.ts)
```

```yaml
# ~/Nango/space/tests/testbeds/staging.testbed.yaml
name: "Staging"
variables:
  baseUrl: { kind: "static", value: "https://staging.internal" }
  testUser: { kind: "credential", credentialRef: "qa-staging-bot", field: "username" }
  testPass: { kind: "credential", credentialRef: "qa-staging-bot", field: "password" }
targets:
  payments: { mcpServerId: "payments-staging" }   # logical target name → concrete binding
```

```yaml
# ~/Nango/space/tests/verification/payments/refund-api.suite.yaml
name: "Refund MCP API Regression"
category: verification                     # verification | evaluation | web-auto
target: payments                           # logical name resolved by the testbed, or a concrete ID
tags: [regression]
judge:
  modelRef: "default_judge"                # LLM or decision model
execution:
  caseTimeoutSec: 60
  parallel: false
cases:
  - id: 10
    name: "Create order"
    input:
      toolName: "payments_create_order"
      args: { requestId: "{{$uuid}}", ts: "{{$timestamp}}", amount: 100 }
    assertions:
      - { type: "jsonpath", path: "$.orderId", op: "exists" }
      - { type: "js_expression", expr: "output.amount === input.args.amount" }
  - id: 20
    name: "Refund order"
    input:
      toolName: "payments_refund"
      args: { orderId: "{{cases.10.output.orderId}}" }
    assertions:
      - { type: "text_match", path: "$.orderId", equals: "{{input.args.orderId}}" }
      - { type: "llm", question: { kind: "check", text: "The response confirms the refund and states a processing timeline." } }
```

Suites may declare their own `variables`; suite variables override testbed variables. A run selects one testbed (the workspace default when omitted).

### 2.2 Unified UI
All three pages share one layout: testbed picker and folder tree → suite list → case editor → run history and evidence. The case editor has three panels: **Input** (top left), **Output** (bottom left), and **Assertions** (right, full height). Verdicts are not a separate panel:
- Assertions are added and listed in the Assertions panel; the add menu offers only the assertion types the category supports.
- After a run, each assertion row shows its result inline: pass/fail, score, and an expandable reason. The panel header shows the case outcome and overall score.
- Editing an assertion marks its last result as stale until the case runs again. Categories differ only in the input editor and in which assertion types are offered:

| Assertion type | Verification | Evaluation | Web Auto |
|---|---|---|---|
| `json_schema` / `jsonpath` / `js_expression` / `text_match` / `metric` | ✅ | ✅ | ✅ |
| `contract` (result matches the tool's declared `outputSchema`; added automatically when present) | ✅ | — | — |
| `trajectory` (tool used / not used, order, arguments, step and turn limits) | — | ✅ | Page actions |
| `llm` / `model` bounded questions | ✅ | ✅ | ✅ (vision judge for screenshots) |
| Metric presets (§4.5) | — | ✅ | — |

---

## 3. Compiler, Variables & Secret Isolation

1. **Compile once**: every entry point compiles the testbed + suite + cases into a frozen `CompiledTestPlan` with stable assertion IDs, so a single-case debug run and a batch run produce the same plan hash.
2. **Built-in functions**: `{{$uuid}}`, `{{$timestamp}}`, `{{$isoTimestamp}}`, `{{$int(min, max)}}`, `{{$randomString(len)}}`, `{{$counter}}`. Generated values are frozen into `input` before execution so assertions can compare against them.
3. **Cross-case references and order**: the compiler builds the dependency list from `{{cases.<id>.…}}` references. Only earlier IDs can be referenced. A referenced case that did not pass makes its dependants `blocked`.
4. **Testing credentials and earliest redaction**:
   - Credential variables must reference credentials with `serviceType === "testing"`; other service types are rejected at save and compile time.
   - `PrivateExecutionContext` holds resolved secrets only for the adapter call. `PublicExecutionResult` (stored, shown, passed to `cases.*`, sent to judges) is scrubbed by `SecretRedactor` at the adapter boundary.

---

## 4. Assertion Engine, Judges & Scoring

### 4.1 Adapter Contract
```ts
export type ExecResult =
  | { kind: "completed"; evidence: ExecutionEvidence; targetError?: { code?: string; message: string } }
  | { kind: "infra_error"; error: { code: string; message: string } };
```
Business errors (`targetError`) can still pass negative assertions. `infra_error` (MCP offline, browser crash, agent not found) marks the case `errored` without running assertions.

### 4.2 `code` Graders (deterministic, run first)
- **`js_expression` and regex**: QuickJS WASM (shared with Codeflow), per-case context, memory limit, interrupt deadline, no pending jobs, strict boolean return. Namespaces: `input`, `output`, `trajectory`, `metrics`, `variables`, `cases`.
- **`json_schema`**: Ajv + `ajv-formats` with an LRU cache keyed by schema hash.
- **`jsonpath`**: a missing path is distinct from `[]`; wildcards report empty branches instead of false-passing.
- **`text_match`**: equals / contains / regex with variable interpolation.
- **`metric`**: thresholds on latency, tokens, cost, steps, turns.
- **`trajectory`**: expected tools with match mode `exact` / `in_order` / `any_order` / `subset` / `superset`, argument matching (exact, JSONPath, or `js_expression`), forbidden tools, max steps.
- If any `code` assertion fails, judge calls are skipped by default.

### 4.3 `llm` and `model` Graders (bounded questions)
Judges never get tools. Each assertion is one bounded question:

| Kind | Answer | Score |
|---|---|---|
| `check` | yes / no | 1 / 0 |
| `scale` | one of N labelled levels | evenly spaced over 0–1 |
| `choice` | one option | per-option score from the suite |

- **`llm` backend**: questions are grouped by assertion or preset, and each group is one `generateObject` call; groups run in parallel. Separate calls keep criteria from influencing each other (a V1 problem). The case transcript is a shared prompt prefix so provider prompt caching keeps the cost down. `questionId` is constrained to `z.enum(ids)` and each answer has a short evidence-grounded reason.
- **`model` backend**: a decision model (JevEval / Jev System One style, or another local/online judge model) answers the same questions and returns calibrated probabilities; the score is the probability-weighted value. `JudgeModelResolver` picks the backend per suite or globally; vision-capable models judge Web Auto screenshots.
- Judges answer on discrete labelled levels rather than free 0–1 numbers, because free numeric scores cluster and are unstable across runs. `scale` defaults to 5 levels, each with a rubric description, stored as 0, 0.25, 0.5, 0.75, 1. The UI shows only the 0–1 score (two decimals) with the level's label, for example `0.75 · Mostly correct`, never the 1–5 level, to avoid two scales. For `scale` assertions the threshold is either 0.75 (default) or 0.5; requirements that must be fully met use a `check` question instead. Decision-model scores are probability-weighted, so they can fall between levels (for example `0.68`). The structured output puts `reason` before the answer.
- Each assertion has a `threshold`: default 0.75 for `scale` (level 4 of 5) and 0.5 for `choice`; `check` must be 1. `required: false` makes an assertion informational.

### 4.4 Multi-Turn Scope and Aggregation
Multi-turn Eval cases are graded in layers: the outcome decides the case, and per-turn checks guard rules that must hold throughout. Scores are never averaged across turns to decide a verdict, because an average hides one severe failure.

| `scope` | Graded against | Typical use |
|---|---|---|
| `conversation` (default) | The whole transcript and final outcome | Task completion, final-state `code` checks on tool results or data, conversation completeness, knowledge retention |
| `turn: <n>` | One scripted turn | A specific expectation for that turn, e.g. confirms before acting, calls a given tool |
| `each_turn` | Every turn separately (with preceding turns as context), then aggregated | Safety, role adherence, turn relevancy |

- `each_turn` aggregation: `all` (any failing turn fails the assertion; for hard rules such as safety and PII) or `ratio` (score = passing turns / total turns, compared with the threshold; for quality).
- The case verdict is unchanged: it passes when all required assertions pass. The case score is the mean of assertion scores, for display and trends only. The UI expands `each_turn` results per turn.
- Scripted turns are fixed, so once the agent deviates, later inputs may no longer fit. Scripted multi-turn cases should rely mainly on `conversation` assertions and use `turn: <n>` only for key turns; adaptive conversations come with simulated users (§7).

### 4.5 Evaluation Metric Presets
V1 had eight built-in dimensions (task completion, tool correctness, faithfulness, code quality, safety, tone, fluency, format), each a fixed 1–5 prompt, all scored together by one judge agent. That was noisy, generic dimensions rarely caught product-specific failures, some dimensions were really code checks, and the prompts could not be edited or versioned. Presets replace them.

**Three preset types**:

| Type | How it is graded | Examples |
|---|---|---|
| Code | `code` assertions, no model call. Used automatically when the case provides the reference data | Expected / forbidden tools, argument match, JSON Schema, keywords, latency / steps / cost limits |
| Decomposed | Built-in pipeline in code: split the output into small items, ask one `check` per item, score = passing items / total | Faithfulness (each factual claim checked against tool outputs and context), answer relevancy (each statement), argument correctness (each call), knowledge retention (each fact from earlier turns) |
| Rubric | Bounded questions with prefilled rubric text | Task completion, answer correctness vs. reference, plan adherence, role / tone, format, safety (PII leakage, prompt-injection resistance, policy violation) |

- **Read-only and versioned**: built-in presets cannot be edited; "Copy to suite" creates an editable assertion. Each result records the preset ID and version, so a preset change never silently shifts historical scores.
- **Evidence per preset**: each preset declares what it needs (final answer, tool results, full trajectory, context, reference) and the judge receives only that.
- **Reference fields on Eval cases** (carried over from V1): `expectation`, `reference` (ground truth), `context`, and `issue` (a problem the user flagged when saving a chat turn as a case). When present, presets grade against them instead of reference-free.
- **Small default set**: a new Eval suite enables task completion, faithfulness, and tool correctness (code when the case lists expected tools). Safety, tone, format, and multi-turn presets are added on demand.
- **Custom criteria**: the user writes a criterion in plain language; an agent in chat drafts it as bounded questions (`check` first, 5-level `scale` when gradation matters) and the user saves it. This is authoring, not part of a run.
- **Trajectory leniency**: trajectory presets check required and forbidden tools by default; exact order is opt-in, because agents can reach a correct outcome by different paths.
- **Judge calibration** (later, with the human review queue): human labels on a small sample measure each preset's and custom judge's agreement with people.

---

## 5. Execution

### 5.1 Scopes
1. **Single case debug**: runs one case (plus the cases it references, reusing their latest outputs when unchanged) with live evidence; keeps the latest N debug runs per case.
2. **Suite**: one background kernel task (`executorKind: "test"`), progress on the Task Board, duplicate-run protection.
3. **Selection / folder / run all**: one parent task that fans out suite tasks with bounded concurrency; selection by folder and tags; one aggregate summary.
4. **Schedule**: `ScheduleTrigger` with `targetType: "test_suite"` and a testbed.

Every terminal run commits an `outbox` notification (desktop + bell) that links to the run. `AbortSignal` cancellation reaches MCP calls, agent tasks, browser workers, and judge calls; remaining cases become `skipped`.

### 5.2 Evaluation Runs
- Each case creates a normal task for the target agent through `kernel.submitTask`, owned by the user who started the run, with `source: test`. Multi-turn cases continue the same session turn by turn.
- The target agent's tools are real. Use a testbed whose credentials and MCP servers point at test environments when tools have side effects.
- Approvals raised by the agent follow the normal HITL path. In unattended (scheduled) runs, an approval request ends the case as `errored` with reason `approval_required`.
- `repeat: k` runs a case k times; the case reports pass rate and pass^k.
- **Evidence comes from the ledger, not the stream**: after each turn's task completes, the adapter loads the normalized transcript (turns, tool calls and results, subtasks, usage, timestamps) from that task's `run_event` tree and grades it. Streaming output is only for live display. Multi-turn cases submit each turn after the previous one completes and grade the whole conversation at the end.
- **Trajectory completeness**: external executors (A2A / REST / CLI / AG-UI) report only what their protocol exposes, so evidence carries `trajectoryComplete`. When it is false, trajectory and faithfulness assertions are `skipped` with reason `insufficient_evidence` instead of failing.
- **Evaluate an existing conversation**: a user can pick an existing chat session or task and apply a suite's assertions to it without re-running. The result is marked one-off and excluded from regression trends, because its input was not controlled. "Save as case" turns it into a repeatable case (with Agent Eval, see Debug-to-test). Sampling production conversations on a schedule is a later extension.

### 5.3 Web Auto Runs
- **Replay driver**: the default `UIAutomationDriver` runs the Playwright library in a daemon-managed worker process. Each case gets a fresh BrowserContext (optionally from a saved `storageState`), headless by default, headed when debugging. Worker count is a small config value; extra cases queue.
- **Script shape**: an async body receiving `{ page, context, expect, vars }`, inline as `script` or in `scriptFile`. The return value becomes `output`.
- **Evidence**: screenshots and Playwright traces on failure (always in debug), console errors, final URL; large artifacts go to `BlobStore`.
- Cases without a script are listed as `skipped (no script)`.

### 5.4 Persistence
- `test_run` (testbed, trigger source, `triggered_by`, plan hash, counts, pass rate, mean scores, duration) and `test_case_result` (outcome state, per-assertion results, scores, attempts, `triage` label and note) for history, trends, and failure filters.
- Detailed evidence lives in `run_event` and `BlobStore` (> 8 KB).
- The run's execution status (completed / failed / cancelled) is separate from the suite verdict.

---

## 6. After the Run: Agents in Chat and Scheduled Tasks

Everything in this section happens outside test execution. A user chats with an agent in the right-hand Chatbot, or a schedule starts an agent task (for example nightly: run the regression suites, then analyse and report). Agents with `role: "tester"` get the testing tools and work with [shared-state-coediting.md](./shared-state-coediting.md).

### 6.1 Testing Tools
1. **Inspect**: the open editor snapshot (suite, cases, selected case, latest outcome) plus `list_test_suites`, `get_test_suite_details`, `get_test_case_details`, `get_mcp_tool_schema`, `get_agent_spec`, `get_assertion_schema`.
2. **Generate (Mode B)**: equivalence classes, boundary values, negative cases, multi-turn scenarios; `create_test_suite` / `create_test_cases` (max 20 per call) write YAML with **`enabled: false`** forced by the server.
3. **Edit (Mode A)**: `propose_page_edit` stages edits on the open case with a diff; the human clicks Save.
4. **Run**: `run_test_case` / `run_test_suite` start normal test runs (the same engine and records as UI-started runs) and return when they finish.
5. **Analyse and report**: `get_test_results` → attribution of each failure with evidence (re-run to detect flakiness, compare with the case intent and the target's current schema or behaviour) → proposed fixes for `test_defect` cases → A2UI report in Canvas via `render_a2ui` (pass rate, trend, failures by attribution, root causes). Attribution labels and case fixes are saved only after human confirmation.
6. **Debug-to-test**: MCP debugger history → verification case; chat turn or `/trace/:taskId` → evaluation case (with Agent Eval).
7. **Safety**: deleting suites or cases is human-only; no delete tool exists.

### 6.2 Writing Web Auto Scripts in Chat
The browser tools (`browser_observe` / `browser_act` / `browser_run_code`) are a general Chatbot capability (see [local-tools-ssh-sandbox.md](./local-tools-ssh-sandbox.md)), not part of the testing engine. When a user opens a Web Auto case whose `intent` or `steps` have no script yet, the agent sees the case through shared state. The user asks it to try the flow; the agent drives the browser with these tools, and once the flow works it builds the Playwright script from the recorded actions (credential values are replaced with `vars.<name>`) and stages it on the case with `propose_page_edit`. The user reviews and clicks Save. The same conversation can update the script of a case that fails after a product change.

---

## 7. Later Phases

- **Simulated users**: an LLM plays the user with persona, goal, stop condition, and max turns; the conversation is then judged with multi-turn presets.
- **Experiments**: run the same dataset against different agents, models, or prompts and compare scores and regressions side by side.
- **Human review queue**: low-confidence or sampled judge results go to a review queue; human labels measure judge agreement and improve rubrics.
- **Red teaming**: evaluation suites of kind `redteam`, generated from vulnerability plugins (prompt injection, indirect injection, tool misuse, PII leakage, system-prompt leakage, excessive agency) × attack strategies (encodings, multi-turn escalation). Reports show attack success rate per category. Run only against test environments.
- **Other UI engines** behind `UIAutomationDriver`: Appium for scripted desktop/mobile replay (execution still only replays saved scripts), and Midscene or Stagehand for natural-language and vision steps used in chat to write scripts. Desktop targets run in an isolated desktop sandbox; see [local-tools-ssh-sandbox.md](./local-tools-ssh-sandbox.md) §5.8.

---

## 8. Implementation & Verification Checklist (P3)

1. **Core engine (`packages/domains/testing/`)**:
   - `schema.ts`: testbed and `.suite.yaml` schemas, integer case IDs, assertion union, category capability matrix.
   - `compiler.ts`: testbed merge, built-in functions, testing-credential resolver, `cases.*` dependency list, private/public context split, immutable `CompiledTestPlan`.
   - `assertions/`: QuickJS JS/regex, Ajv LRU, strict JSONPath, `contract`, `trajectory`, `metric`.
   - `judge.ts`: bounded questions, tool-less `generateObject` with `z.enum(ids)`, `JudgeModelResolver` for LLM and decision-model backends, 0–1 scoring with thresholds.
   - `presets/` (with Agent Eval): versioned built-in presets (code, decomposed pipelines, rubrics) with declared evidence; judge groups run in parallel.
   - `adapters/`: `McpAdapter` (via `ToolInvoker`), `AgentAdapter` (via `kernel.submitTask`), `UiAutoAdapter` (Playwright worker pool behind `UIAutomationDriver`).
   - `service.ts`: single `TestService` for all scopes, ordered or parallel case scheduling with `blocked` propagation, bounded suite fan-out, `test_run` / `test_case_result`, outbox notifications.
   - `tester-tools.ts`: testing tools for agents (§6.1); no delete tool.
2. **UI (`packages/ui`)**: shared testing shell (testbed picker, folder tree, suite list, case editor, assertion editor, run history, evidence viewer with screenshots and trace links), live progress, attribution labels.

### First Delivery: Shared Engine + MCP Verification as a Non-LLM Task Executor

The first slice proves that a `Task` does not need an `Agent`. It reuses the kernel lifecycle and `ToolInvoker`; it must not introduce its own scheduler, approval path or recovery logic.

- **Shape**: one suite run = one kernel task (`executorKind: "test"`) with the compiled plan in `task.input`. Cases run inside that task in ID order. Every MCP call goes through `ToolInvoker` with origin `test`; an unexpected operation stops the case.
- **Records**: case progress, assertions and evidence are `run_event`s; `test_run` and `test_case_result` rows are committed with them.
- **Scope**: testbeds, `code` graders, `llm` `check` questions, scoring, run-all fan-out, the shared testing UI, and Save as Test Case from the MCP debugger.
- **Acceptance**: a suite with passing, failing, erroring and blocked cases yields the right states with `completed` execution status; killing the daemon mid-suite and restarting continues from the last committed case; a scheduled `test_suite` target is accepted once the executor is registered.

### Verification Gate
- **Containment & security**: QuickJS blocks host access, infinite loops, and async false-passes; non-`testing` credentials are rejected; public results and judge prompts contain no secrets.
- **Parity**: single-case debug, suite run, and tester `run_test_case` produce identical plan hashes and verdict structures.
- **Ordering**: a failed case blocks its dependants; `parallel: true` with `cases.*` references is rejected at compile time.
- **Judges**: LLM and mocked decision-model backends answer the same bounded questions, cover every question ID, and abort on `AbortSignal`.
- **Web Auto**: cases run in isolated BrowserContexts across the worker pool; cases without a script are skipped; cancelling mid-run closes browsers and skips remaining cases.
