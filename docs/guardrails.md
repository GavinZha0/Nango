# Safety Guardrails & Agent Middleware Pipeline Subsystem

> **Audience**: Full-stack engineers, AI agent pipeline developers, security architects  
> **See also**: [`docs/architecture.md`](./architecture.md), [`docs/orchestrator.md`](./orchestrator.md), [`docs/ssh.md`](./ssh.md), [`docs/host-files.md`](./host-files.md)

This document is the authoritative specification for the **Safety Guardrails & Agent Middleware Pipeline** subsystem in Nango. It describes the 4-layer safety model, the tool middleware pipeline, the 3-tier tool risk registry, unified HITL / headless approval, input/output content safety policies, process caching, and the administrator control plane.

---

## 1. Overview & Architectural Philosophy

### 1.1 Why an Interceptor Pipeline?
Cross-cutting execution concerns — pre-execution hard policy checks, HITL / headless approval gating, error envelope normalization, and external output sanitization — live in an **ordered, composable interceptor chain** wrapping both server-side tools and borrowed MCP providers:
- **Built-in execution**: Local execution paths (Built-in Agents, Workflows, Schedules, Evaluations) enforce the full pipeline.
- **External backend observation**: External agent platforms (agno / Mastra / Dify) execute tools upstream; Nango's boundary applies incoming prompt scanning and outbound SSE redaction on the message stream.

### 1.2 Four-Layer Safety Model
1. **Layer 1 · Hard Invariants (Non-Bypassable, Fail Fast before Approval)**:
   - RunAdmission validation (`admitRun`) & RBAC / entity visibility checks.
   - Credential confinement (AES-256-GCM; decrypted strictly within server memory).
   - Pre-HITL hard policy pre-check (`precheck.server.ts`):
     - SSH host `commandDeny` / `commandAllow` regex policy (`lib/ssh/policy.ts`).
     - Local Shell enabled check, sensitive command (`.env` / credential stores), and CWD guard (`lib/local-shell/command-guard.server.ts`).
     - Sandbox static AST / regex scan (`lib/sandbox/static-scan.ts`, memoized across precheck and in-tool defense-in-depth).
     - DataSource SQL AST policy (`lib/data-sources/policy.ts` — `readOnly`, single-statement, table allow/deny).
     - Host Files write path jail (`READ_ONLY_MOUNT` / `PATH_ESCAPE` / `INVALID_PATH`) and `download_file` static policy (HTTPS, dot-segments, `download.allowed_extensions`).
   - Execution-time hard jails: Sandbox isolation (`dify-sandbox` container or Node `--permission` Pyodide WASM), SQL AST read-only `SELECT` parsing, and Host Files workspace jail (`host.file.root` + `host.file.extra_roots` with `ro`/`rw` access, no symlinks).
2. **Layer 2 · 3-Tier Risk Classification (`risk-registry.ts`)**:
   - Classifies every tool call into `low` / `high` / `critical` using static built-in metadata, MCP standard annotations (`readOnlyHint` / `destructiveHint`), SSH allowlist status, and dynamic parameter escalation (`DANGEROUS_SSH_PATTERNS`, `DANGEROUS_LOCAL_SHELL_PATTERNS`, write SQL, slide delete).
3. **Layer 3 · Unified Approval & Headless Gate (`tool-approval.ts`, `middlewares.ts`)**:
   - Single pure synchronous decision (`evaluateApprovalDecision`) combining per-agent `approvalMode` (`always` / `auto` / `never`) with `riskLevel`:
     - `always`: approves every non-exempt tool.
     - `auto`: approves `high` and `critical`; passes `low`.
     - `never`: skips all approval gates (relying on Layer 1 hard policies — SSH allow/deny, SQL AST, Host Files jail, Local Shell guard, Sandbox static scan — as the non-bypassable floor).
   - **G20 Headless Deny**: automated runs (`async` / `schedule` / `evaluator`, `ctx.isHeadless = true`) immediately reject any call with `decision.needsApproval === true` (`POLICY_DENIED`) instead of hanging for timeout.
4. **Layer 4 · Post-Execution & Content Safety (`sanitizer.ts`, `input-safety.ts`, `output-safety.ts`)** (toggleable exclusively in `/admin/guardrails`, hidden from Admin → Config):
   - Incoming prompt scanning (`guardrail.input_injection.enabled`, default `true`).
   - External tool result framework-tag sanitization & MCP image offload (`guardrail.result_sanitization.enabled`, default `true`).
   - Outbound SSE & persisted message redaction (`guardrail.output_redaction.enabled`, default `true`).
   - Input / output AI Moderation nodes (`guardrail.model_eval.input.enabled` / `guardrail.model_eval.output.enabled`, default `false`, reserved for future decision model integration).

---

## 2. Tool Middleware Pipeline (`src/lib/agent-pipeline/middlewares.ts`)

```
                      [Tool Call Request]
                               │
                               ▼
               ┌───────────────────────────────┐
               │    ToolApprovalMiddleware     │  (order: 40)
               │    - Skip APPROVAL_EXEMPT     │
               │    - Layer 1 Hard Pre-Check   │
               │    - Risk Classification      │
               │    - G20 Headless Deny        │
               │    - HITL Approval Gate       │
               └───────────────┬───────────────┘
                               │ pass
                               ▼
               ┌───────────────────────────────┐
               │  ToolErrorHandlingMiddleware  │  (order: 50)
               │  - Traps thrown exceptions    │
               │  - Emits {isError, message}   │
               └───────────────┬───────────────┘
                               │
                               ▼
                    [Tool Execution Target]
               (MCP / Built-in / Skill / Code)
                               │
                               ▼
               ┌───────────────────────────────┐
               │ToolResultSanitizationMiddleware(order: 55, toggleable)
               │  - Strips framework tags from │
               │    external web/MCP outputs   │
               │  - Caches/crops large images  │
               └───────────────┬───────────────┘
                               │
                               ▼
                      [Model Tool Result]
```

All middlewares implement `ToolMiddleware` (`src/lib/agent-pipeline/types.ts`) and are composed via `composeToolPipeline` and `composePipelinedMcpProvider` (`src/lib/agent-pipeline/compose.ts`).

---

## 3. Tool Risk Registry (`risk-registry.ts`)

Tools are classified into **3 risk tiers** (`RiskLevel = "low" | "high" | "critical"`):

```typescript
export interface ToolRiskMeta {
  readonly source?: "builtin" | "mcp";
  readonly rawToolName?: string;
  readonly mcpServerId?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly riskLevel?: "low" | "high" | "critical";
  readonly sideEffects?: "none" | "read" | "write" | "destructive";
}

export interface ToolRiskEvaluation {
  readonly riskLevel: "low" | "high" | "critical";
  readonly sideEffects: "none" | "read" | "write" | "destructive";
  readonly dynamicallyEscalated: boolean;
  readonly reason?: string;
}
```

### 3.1 Classification Rules
- **Built-in Map (`BUILTIN_TOOL_RISK_MAP`)**:
  - `low`: read-only tools (`read_file`, `find_files`, `grep_files`, `web_search`, `list_kb_pages`, `read_kb_page`, `fetch_calendar_events`, `extract_dataset_by_sql`, `run_skill_sql_script`, etc.) plus sandboxed/reviewed/idempotent operations (`run_code_in_sandbox`, `run_skill_script`, `run_skill_script_on_ssh`, `create_folder`, `stop_local_command`, `ssh_pull_file`).
  - `high`: real workspace writes & external mutations (`write_file`, `edit_file`, `move_file`, `download_file`, `ssh_push_file`, unrestricted `run_ssh_command`, `run_local_command`, `create_schedule`, `update_schedule`, `delete_schedule`).
  - `critical`: destructive tools (`delete_file`).
- **SSH Allowlist Interaction**: When an SSH host defines an explicit `commandAllow` allowlist, non-dangerous commands drop from `high` to `low` (running without approval in `auto` mode), while dangerous patterns still dynamically escalate to `critical`.
- **MCP Namespace Isolation**: MCP calls carry `ToolCall.mcp` (`mcpServerId`, `rawToolName`, `annotations`). They never match `BUILTIN_TOOL_RISK_MAP` or `APPROVAL_EXEMPT_TOOLS`. `destructiveHint: true` → `critical`; `readOnlyHint: true` → `low`; unannotated MCP tools default to `low`.
- **Dynamic Parameter Escalation & Read-Only Classification**:
  - `run_ssh_command`, `run_local_command`, and `run_skill_script_on_ssh` (`args` only, never reviewed script bytes) escalate to `critical` (`dynamicallyEscalated: true`) on destructive commands (`rm`, `drop`, `shutdown`, `reboot`, `git reset --hard`, `Format-Volume`, etc.).
  - `run_local_command` downgrades single, non-chained, side-effect-free inspection commands (`isReadOnlyLocalCommand` — e.g. `git status/diff/log/show`, `ls`/`dir`/`pwd`, `rg`/`grep`, `which`/`where`, CLI `--version`) from `high` to `low` (`sideEffects: "read"`) so routine read-only checks run without prompting under `auto` mode.
  - `extract_dataset_by_sql` escalates AST-detected write SQL (on non-read-only sources) to `high`; `edit_bento_slides` escalates `action === "delete"` to `high`.

---

## 4. Input & Output Content Guardrails

### 4.1 Safety Policies Model (`safety_policy`)
Policies decouple **Scope**, **Category**, **Match Type**, **Action**, and **Severity**:
- **Scope**: `input` (User Prompt) · `output` (LLM Response) · `global` (Both).
- **Category**: `input_injection` (Prompt Injection — `input` scope only) · `secret_leak` (Secret Leak) · `output_redaction` (PII Redaction) · `topic_guard` (Topic Guard).
- **Match Type**: `regex` (ReDoS-checked in a `node:vm` sandbox on save and input execution) or `keyword_list` (normalized to deduplicated `string[]`, matched case-insensitively longest-first).
- **Action**:
  - `input` scope supports `block`, `redact`, and `warn`.
  - `output` and `global` scopes are restricted to `redact` (matching real-time SSE stream redaction semantics), with customizable `replacement` text (defaults to `[REDACTED]`).

### 4.2 Input Safety (`input-safety.ts`)
- Triggered on incoming chat requests in `src/lib/backends/runtime.server.ts` when `guardrail.input_injection.enabled` is true.
- Evaluates active `input` and `global` regex & keyword rules. Records audit entries for `block`, `warn`, and `redact` hits (logging the already-redacted preview on `redact` so raw secrets are never persisted in audit logs).

### 4.3 Output Redaction (`output-safety.ts`)
- Applies active `output` and `global` redact rules (both `regex` and `keyword_list`) via `SlidingWindowRedactor` / `SseStreamRedactor` (60-char sliding window) on streamed SSE responses and via `redactSensitiveText` on persisted messages in `PersistingAgent`.
- Controlled by `guardrail.output_redaction.enabled`. Falls back to `DEFAULT_REDACTION_RULES` only before the DB cache has been loaded.

### 4.4 Tool Result Sanitization (`sanitizer.ts`)
- Controlled by `guardrail.result_sanitization.enabled` (middleware order 55).
- Decodes encoded angle brackets and neutralizes framework control tags (`<system-reminder>`, `<|im_start|>`, `<assistant>`, etc.) in outputs from external tools (`web_search`, external MCP servers) without wrapping/altering JSON structure.
- Offloads oversized base64 MCP images to `/api/media/tool-image/<id>` when `mcp.crop_image_for_llm` is enabled.

---

## 5. Control Plane & Data Model

### 5.1 Admin Page (`/admin/guardrails`)
An admin-only control plane (`src/app/(workspace)/admin/guardrails/page.tsx`) with two tabs:
1. **Config Tab**:
   - **12-Node Security Pipeline Visualizer**: Interactive serpentine view (`Active` count + live 24h interception count from DB `COUNT(*)`) covering ingress/egress boundaries, immutable invariants (with live Sandbox mode, Local Shell, and approval timeout status), and toggleable guardrails.
   - **Safety Policies Table**: Manage regex and keyword rules with explicit Scope badges (`Input` / `Output` / `Both`), scope-filtered Categories, Match Type, Severity, Action, and Replacement text.
2. **Audit Tab**:
   - Filterable interception log stream (`Stage`, `Severity`, global search) with expandable payload context (`snippet` / `reason` / `preview`).

### 5.2 Database Tables
- **`safety_policy`**: Dynamic regex, keyword list, and AI moderation rules (`name`, `display_name`, `category`, `policy_type`, `action`, `severity`, `scope`, `enabled`, `policy_config`). Seeded on boot with baseline PII, secret, injection, and destructive-command rules.
- **`safety_interception_log`**: Append-only security audit log recording stage, category, matched policy metadata, tool name, action, severity, and payload.

### 5.3 Process Cache & Startup Bootstrap
- Cached under `globalThis.__nango_guardrail_state` (`{ safetyPolicies, loaded }`).
- Loaded at process startup in `src/instrumentation.ts` (`loadAllGuardrailConfigs()`), lazily loaded on first `scanIncomingPrompt` if uninitialized, and invalidated/reloaded on admin writes via `invalidateGuardrailCache()`.
