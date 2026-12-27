# External Agent Executors & A2A v1.0+ Integration

> **Scope**: Unified `Executor` contract for external agents (`a2a`, `agui`, `rest`, `cli`, `acp`), file-first endpoint configuration, A2A v1.0+ two-stage discovery & lifecycle, AG-UI native SSE passthrough, REST/CLI/ACP adapters, sleep-and-wake long-running execution, HITL suspension, cancellation, and crash recovery.  
> **Related Specs**: [Long-Running Tasks](../02-kernel/long-running-tasks.md) · [Protocol & Gateway](../01-architecture/protocol-and-gateway.md) · [Credentials & Auth](../01-architecture/credentials-and-auth.md) · [Safety Guardrails](../01-architecture/security-and-guardrails.md)

---

## 1. Design Principles & V2 Simplifications

All external agent platforms (A2A, AG-UI, Agno/Mastra/Dify REST) and local CLI/coding agents (CLI, ACP) are treated as **first-class peers** to built-in agents. There is no separate "external runner" or "coding agent subsystem":

1. **One Backbone**: Every external execution creates a standard `task` and `run`, emits normalized `CanonicalEvent` frames (preserving `raw`), suspends durably to `interaction` or `sleeping`, and delivers notifications via `outbox`.
2. **Uniform Template Addressing (A2A & AG-UI)**: Both `a2a` and `agui` use a single addressing rule—**URL template with `{agentId}` + explicit `agentIds: string[]`** (no single-agent `"default"` fallback branch). An agent's canonical ID strictly equals its entry in `agentIds`.
3. **Single-Path Stateless Resume**: `Executor.respond()` is removed. All HITL resumption flows through `start(ctx)` reading persisted `ctx.resumeInteractions` and `run.externalRef` from SQLite—zero in-memory promises, fully restart-safe.
4. **Control Plane vs. Data Plane Separation**: Capability discovery (`discoverCapabilities`) runs on demand in the control plane and refreshes an immutable in-memory catalog snapshot; hot-path task dispatch never performs discovery round-trips.
5. **No CopilotKit / RxJS / Placeholder Baggage**: Native `fetch` + WHATWG SSE + lightweight JSON-RPC 2.0 + `@agentclientprotocol/sdk` replace V1's `HttpAgent`, RxJS `Observable`, dual client/server registries, and `"empty"/"none"` credential placeholders (`CredentialVault` natively supports `authType: "none"`).

---

## 2. Architecture & Package Layout

```mermaid
flowchart TD
    Kernel["NangoKernel (packages/kernel)"] -->|"Executor.start / cancel / resume"| Reg["ExecutorRegistry (packages/domains/executors)"]

    subgraph Executors["packages/domains/executors/src/"]
        Reg --> A2A["A2aExecutor (@a2a-js/sdk · v1.0+)"]
        Reg --> AGUI["AguiExecutor (Native fetch + SSE)"]
        Reg --> REST["RestExecutor (Agno / Mastra / Dify / Async Job)"]
        Reg --> CLI["CliExecutor (Local subprocess + tree kill)"]
        Reg --> ACP["AcpExecutor (@agentclientprotocol/sdk · P4)"]
        Kit["shared/sse.ts + ssrf.ts + normalizer.ts"]
    end

    A2A & AGUI & REST --> Auth["AuthResolver (Static / OAuth 2.1 / Token Server / mTLS)"]
    A2A & AGUI & REST --> SSRF["SSRF Guard (IP & Redirect Validation)"]
    A2A & REST --> Poller["AsyncJobPoller (Trigger) + Optional Push Webhook"]
    Poller -->|"dedupe_key"| Inbox["Event Inbox (SQLite)"]
    Executors -->|"CanonicalEvent + Redact + BlobStore"| Kernel
```

### Target Module Structure (`packages/domains/executors/src/`)
- `index.ts` — Exports all executor classes and registration helpers.
- `shared/sse.ts` — Lightweight WHATWG SSE parser (`event:` + `data:` framing, abort-safe).
- `shared/template.ts` — Uniform `{agentId}` URL template validator and encoder (`encodeURIComponent`).
- `shared/ssrf.ts` — Hostname DNS resolution check (blocks private/link-local/metadata IPs when configured) + per-hop redirect validation.
- `a2a/executor.ts` & `a2a/discovery.ts` — A2A v1.0+ client, two-stage AgentCard discovery, streaming + `GetTask` polling + `CancelTask` + artifact ingestion.
- `agui/executor.ts` — Native AG-UI HTTP+SSE client and event mapper.
- `rest/executor.ts` — Platform presets (`agno`, `mastra`, `dify`) and generic async REST job adapter (`POST /jobs` + `GET /jobs/:id`).
- `cli/executor.ts` — Local CLI subprocess executor scoped to `task.workingDir` with process-tree cleanup.
- `acp/executor.ts` *(P4)* — ACP `stdio` coding agent adapter (`workingDir` / `gitWorktree`).

---

## 3. Unified TypeScript Contracts

### 3.1 `Executor` Interface (`@nango/shared`)

```ts
export type ExternalExecutorKind = "a2a" | "agui" | "rest" | "cli" | "acp";

export interface ExternalRunRef {
  readonly kind: ExternalExecutorKind;
  readonly remoteTaskId: string;
  readonly endpoint: string;
  readonly contextId?: string;
  readonly cursor?: string;
  readonly meta?: Record<string, unknown>;
}

export interface ExecutorCapabilities {
  streaming: boolean;
  asyncTasks: boolean;
  hitl: boolean;
  resume: boolean;
  pushNotifications?: boolean;
  extendedAgentCard?: boolean;
}

export interface DiscoveredExternalAgent {
  id: string; // Strictly equals configured agentIds[i]
  executorKind: ExternalExecutorKind;
  name: string;
  description?: string;
  version?: string;
  endpoint: string; // Resolved active HTTP endpoint (post-extended-card switch)
  capabilities: ExecutorCapabilities;
  skills?: Array<{
    id: string;
    name: string;
    description?: string;
    tags?: string[];
    examples?: string[];
    inputModes?: string[];
    outputModes?: string[];
  }>;
  inputModes?: string[];
  outputModes?: string[];
  supportedInterfaces?: Array<{ url: string; protocolBinding: string }>;
  securitySchemes?: Record<string, unknown>; // Informational display in UI
  documentationUrl?: string;
  iconUrl?: string;
}

export interface Executor {
  readonly kind: string;
  discoverCapabilities?(): Promise<ExecutorCapabilities>;
  start(ctx: RunContext, signal: AbortSignal): AsyncIterable<CanonicalEvent>;
  cancel(runId: string, ref?: ExternalRunRef | null): Promise<void>;
}
```

### 3.2 File-First Configuration (`~/NangoSpace/config/external-agents.yaml`)

External endpoints are declared declaratively in `~/NangoSpace/config/external-agents.yaml` (reloaded atomically by `WorkspaceManager`). Secrets are **never** stored here—only stable logical `credentialRef` names (e.g., `team-a2a-token`) resolved by `AuthResolver` (`serviceType: "agent"`).

```yaml
endpoints:
  - id: agno-a2a
    kind: a2a
    enabled: true
    urlTemplate: "https://agents.internal/agents/{agentId}/a2a"
    agentIds:
      - researcher
      - data_analyst
    credentialRef: "team-a2a-token"    # Optional logical name; omit or use authType="none" for anonymous endpoints
    syncTimeoutSec: 300
    asyncTimeoutSec: 1800

  - id: mastra-agui
    kind: agui
    enabled: true
    urlTemplate: "http://127.0.0.1:4111/agents/{agentId}/agui"
    agentIds:
      - sql_copilot
    credentialRef: "team-agui-token"
    sendFullHistory: true

  - id: dify-legacy
    kind: rest
    preset: dify                       # agno | mastra | dify | async_job
    enabled: true
    urlTemplate: "https://dify.internal/v1/chat-messages"
    agentIds:
      - support_bot
    credentialRef: "team-dify-token"

  - id: local-claude-cli
    kind: cli
    cliPreset: claude                  # generic | antigravity | claude | codex | kimi
    enabled: true
    command: "claude"
    workingDir: "/path/to/project"     # Optional default; overridden by session/task workingDir
    syncTimeoutSec: 600
```

> **Boundary for External Coding Agents (`cli` / `acp`)**: Nango acts strictly as a **thin UI & protocol bridge** to locally installed coding agents (streaming events, passing task `workingDir`, and surfacing approvals). Nango deliberately does **not** build a heavy coding-fleet SOP orchestrator on top of them; deterministic exit-code or test verification belongs in ops Skills or the testing platform rather than `packages/kernel`.

**Uniform URL Resolution Rule (A2A & AG-UI)**:
- `urlTemplate` **must** contain `{agentId}` and `agentIds` **must** be a non-empty array of unique slugs (`^[A-Za-z0-9._-]{1,128}$`).
- `resolveTemplateUrl(urlTemplate, agentId)` replaces `{agentId}` with `encodeURIComponent(agentId)` and strips trailing slashes.
- Validation fails fast at config load time (`WorkspaceSnapshot.errors`) if `{agentId}` is missing or `agentIds` is empty.

---

## 4. A2A v1.0+ Client Specification (`A2aExecutor`)

Built directly on native `fetch` + JSON-RPC 2.0 + WHATWG SSE (zero heavy third-party A2A SDK dependencies), compliant with A2A v1.0+.

### 4.1 Transport & Scope Boundaries
- **HTTP Bindings Only**: Supports `HTTP+JSON` / JSON-RPC 2.0 over HTTP/HTTPS POST and SSE (`text/event-stream`). When inspecting `supportedInterfaces[]`, gRPC bindings are skipped and surfaced as informational badges in the UI.
- **Authentication**: Delegated to `AuthResolver` (supports `none`, `bearer_token`, `api_key`, `oauth2_pkce`, `oauth2_client_credentials`, `token_server`, `mtls`). Declared `securitySchemes` on the remote `AgentCard` are displayed in the UI for operator visibility.
- **Signatures & Extensions**: `AgentCard.signatures` and `capabilities.extensions` are preserved as read-only audit metadata in `DiscoveredExternalAgent`.

### 4.2 Two-Stage Discovery & Extended AgentCard Switching

```mermaid
sequenceDiagram
    autonumber
    participant UI as Control Plane / UI Refresh
    participant Disc as a2a/discovery.ts
    participant Auth as AuthResolver
    participant Remote as External A2A Server

    loop For each agentId in config.agentIds
        Disc->>Disc: url = resolveTemplateUrl(urlTemplate, agentId)
        Disc->>Remote: GET {url}/.well-known/agent-card.json
        Remote-->>Disc: Public AgentCard

        opt card.capabilities.extendedAgentCard === true && credentialRef present
            Disc->>Auth: resolveHeaders(credentialRef, serviceType="agent")
            Auth-->>Disc: Auth Headers (omitted if authType="none")
            Disc->>Remote: GetExtendedAgentCard (authenticated)
            Remote-->>Disc: Extended AgentCard (unlocked skills + private HTTP endpoint)
            Note over Disc: Replace public card per A2A spec; validate new endpoint via SSRF guard
        end

        Disc->>UI: Project into DiscoveredExternalAgent (id = agentId)
    end
```

### 4.3 Polymorphic Execution, Sleep-and-Wake, and HITL Resume

```mermaid
sequenceDiagram
    autonumber
    participant Kernel as NangoKernel
    participant A2A as A2aExecutor
    participant Remote as Remote A2A Agent
    participant Poller as AsyncJobPoller / Webhook

    Kernel->>A2A: start(ctx, signal)
    alt Fresh invocation (no resumeInteractions)
        A2A->>Remote: SendStreamingMessage (if streaming) or SendMessage
    else Resuming from HITL (ctx.resumeInteractions + run.externalRef)
        A2A->>Remote: SendMessage(taskId=ref.remoteTaskId, answer=decision)
    end

    alt Direct Message returned
        Remote-->>A2A: Message (TextPart / FilePart / DataPart)
        A2A->>Kernel: Emit text.message + ingest artifacts → completed
    else Stateful Task returned
        Remote-->>A2A: Task { id: remoteTaskId, state }
        A2A->>Kernel: Persist run.external_ref_json { kind: "a2a", remoteTaskId, endpoint }

        alt Stream stays working or non-streaming long task
            A2A->>Kernel: primitives.waitFor({ eventTypes: ["a2a.task.updated"], meta: { remoteTaskId } })
            Note over Kernel: task=sleeping, run=sleeping; slot & socket released
            Poller->>Remote: GetTask(remoteTaskId) [or receive signed Push Webhook]
            Remote-->>Poller: state = INPUT_REQUIRED | AUTH_REQUIRED | COMPLETED | FAILED
            Poller->>Kernel: submitInboxEvent(dedupeKey="a2a:<remoteTaskId>:<state>:<seq>")
            Kernel->>A2A: Schedule resumed Run
        end

        alt State is TASK_STATE_INPUT_REQUIRED or AUTH_REQUIRED
            A2A->>A2A: Extract prompt safely from task.status.message.parts[]
            A2A->>Kernel: primitives.ask({ kind: "question", title, payload: { remoteTaskId, prompt, state } })
            Note over Kernel: task=waiting_interaction, outbox=desktop; zero memory held
        else State is TASK_STATE_COMPLETED
            A2A->>A2A: Ingest FilePart & Task.artifacts → BlobStore / ArtifactStorage
            A2A->>Kernel: Commit text.message + artifact refs + taskStatus="completed"
        else State is FAILED / CANCELED / REJECTED
            A2A->>Kernel: Commit run.failed + taskStatus="failed"
        end
    end
```

### 4.4 Key A2A Invariants
1. **Safe Status Text Extraction**: `TaskStatus.message` is a structured A2A `Message` with `parts[]`, never a raw string. Always extract text from `parts` (`part.text`) to avoid `[object Object]` corruption.
2. **Multi-Turn `contextId` Policy**:
   - Direct 1:1 chat (`session.kind === "chat"` and `task.parentTaskId === null`): pass `contextId = ctx.sessionId` so the remote A2A agent maintains multi-turn affinity.
   - Supervisor delegated subtasks (`task.parentTaskId !== null`): omit `contextId` so each delegated task runs in a clean, self-contained context.
3. **Dual-Path Wake (Desktop Reality)**: Outbound `GetTask` polling via `AsyncJobPoller` (backoff `1s → 2s → 5s → 10s`) is the mandatory default (NAT/firewall safe). Signed Push Webhooks (`POST /api/webhooks/a2a/:taskId` verified via HMAC token) are optional for LAN/VPN servers. Both use the identical `dedupeKey` (`a2a:<remoteTaskId>:<state>:<seq>`) for exact-once wakeup.
4. **Artifact Ingestion**: `TextPart` maps to `text.delta` / `text.message`; `FilePart` (inline base64 or URI) and `Task.artifacts` are persisted into `BlobStore` / `ArtifactStorage` and emitted as `custom` (`artifact.created`) events so they appear in the Outcomes panel and Task Board.
5. **Remote Cancellation**: `cancel(runId, ref)` calls `a2aClient.cancelTask(ref.remoteTaskId)` on user stop, timeout, or parent cascade cancel.

---

## 5. AG-UI, REST, CLI & ACP Executors

### 5.1 `AguiExecutor` (Native HTTP + SSE Passthrough)
- Connects directly to any AG-UI-native server (Agno `AGUI()`, Mastra `@ag-ui/mastra`, LangGraph, PydanticAI) using `resolveTemplateUrl(urlTemplate, agentId)` + `AuthResolver` headers.
- Sends standard AG-UI run payload (`threadId: ctx.sessionId`, `runId: ctx.run.id`, `messages` reconstructed from SQLite when `sendFullHistory: true`).
- Parses SSE frames directly via `shared/sse.ts` and maps events to `CanonicalEvent` (preserving `raw`):
  - `TEXT_MESSAGE_CONTENT` → `text.delta` (and assembled `text.message` on `TEXT_MESSAGE_END`)
  - `TOOL_CALL_START` / `_ARGS` / `_END` → `tool.call`
  - `TOOL_CALL_RESULT` → `tool.result`
  - `RUN_ERROR` → `run.failed`
  - AG-UI Interrupt event → `primitives.ask(...)` (`waiting_interaction`)
- **Cancellation**: `AbortController` immediately aborts the upstream `fetch` stream.

### 5.2 `RestExecutor` (Platform Presets + Generic Async Job)
- **Platform Presets (`agno` | `mastra` | `dify`)**: Thin SSE-to-`CanonicalEvent` mappers over `shared/sse.ts` for legacy non-A2A/non-AG-UI deployments:
  - `agno`: maps `*Delta`/`*Step` chunks, filters internal framework noise.
  - `mastra`: deduplicates repeated tool-call frames.
  - `dify`: persists remote `conversation_id` in `run.external_ref_json` for multi-turn continuity.
- **Generic Async Job Preset (`async_job`)**:
  - `POST <submitUrl>` → extracts `jobId` → persists `run.external_ref_json` → `primitives.waitFor({ eventTypes: ["rest.job.completed"], meta: { jobId } })` → `AsyncJobPoller` polls `GET <statusUrl>` → wakes task on terminal state → `DELETE <cancelUrl>` on cancel.

### 5.3 `CliExecutor` (Local Subprocess Bridge — Gated by `host.shell.enabled`)
- Governed by configuration (`host.shell.enabled`, default `false`) — no hardcoded `local` vs `team` mode split.
- Resolves working directory in order: `task.workingDir` → `session.workingDir` → `endpoint.workingDir` → workspace root, and validates the resolved `cwd` against `SecurityGateway` Layer 1 path jail before spawning.
- Supports 5 presets (`generic`, `antigravity`, `claude`, `codex`, `kimi`):
  - `generic`: streams raw stdout chunks with `{{goal}}`, `{{sessionId}}`, `{{workingDir}}` arg substitution.
  - Structured presets (`antigravity`, `claude`, `codex`, `kimi`): parse JSONL events (`text.delta`, `reasoning.delta`, `tool.call`, `tool.result`, `usage`) and persist remote session/conversation IDs for native multi-turn resume (`--conversation` / `--resume` / `exec resume` / `--session`).
- Runs with a **stripped allowlisted environment** (`buildSafeCliEnv`, never inherits daemon secrets), closed `stdin`, Windows `.exe`/`.cmd` shim unwrapping without `cmd.exe` shell injection, and full process-tree termination on abort/timeout (`taskkill /T /F` on Windows, process-group `SIGTERM` → `SIGKILL` on macOS/Linux). `stderr` is buffered (capped at 8 KB) for exit diagnostics; large assistant messages (> 8 KB) are auto-externalized by the kernel's `BlobStore`.

### 5.4 `AcpExecutor` *(P4 — Local Workbench Coding Agent Slot)*
- Disabled by default when `deploymentMode === "team"` (local desktop workbench only).
- Integrates OpenCode, Goose, Pi, etc. via official `@agentclientprotocol/sdk` over `stdio`.
- Binds strictly to `task.workingDir` (or optional `gitWorktree` isolation directory).
- Maps ACP permission requests directly to `primitives.ask({ kind: "approval", ... })`; maps file diffs and terminal output to `custom` (`artifact.diff`, `terminal.chunk`) with `raw` preserved.

---

## 6. Crash Recovery & Security Boundaries

### 6.1 Crash Recovery Matrix (`recoverOnBoot`)

| Executor Kind | Has `run.external_ref_json`? | Behavior on `NangoKernel.boot()` |
|---|---|---|
| `a2a` / `rest(async_job)` | Yes (`remoteTaskId` / `jobId`) | Call `executor.resume(run)`: query `GetTask` / `GET /jobs/:id`. If still running → transition to `sleeping` for `AsyncJobPoller`; if `input_required` → create `interaction`; if terminal → finalize task. |
| `a2a` / `rest` / `agui` | No (crashed before handle persisted) | Mark `run = crashed`, `task = failed(process_crashed)`. **Never blindly resend initial request** (prevents duplicate remote side effects). |
| `cli` / `acp` | N/A (local child died with daemon) | Mark `run = crashed`, `task = failed(process_crashed)` and report interruption; user/Supervisor decides whether to retry. |

### 6.2 Security Invariants
1. **Late-Bound Auth Only**: `AuthResolver` injects headers only inside the executor's `fetch` call (`serviceType: "agent"`). Plaintext tokens never enter `run_event`, `external_ref_json`, logs, or LLM context.
2. **SSRF Protection**: Every resolved URL (including dynamically switched A2A `GetExtendedAgentCard` endpoints) passes `shared/url.ts`, blocking non-HTTP(S) schemes and cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`, `100.100.100.200`, `fd00:ec2::*`) while allowing localhost and private LAN services.
3. **Output Redaction & Untrusted Framing**: All external executor outputs run through `SecretRedactor` before persistence or streaming. When an external subtask wakes a parent Supervisor via `inbox`, its summary is wrapped by `formatInboxAsData()` as untrusted data.

---

## 7. Implementation & Verification Checklist (P2 / P4)

### Phase 2A — Kernel & Shared Contract Updates
1. Remove unused `Executor.respond()` and add `ExternalRunRef` / `discover?()` to [packages/shared/src/extensions.ts](../../packages/shared/src/extensions.ts).
2. Add `external_ref_json` column to `run` table (`MIGRATIONS` v3 in [packages/kernel/src/db/schema.ts](../../packages/kernel/src/db/schema.ts); v2 is `session.user_id`) and `store.setRunExternalRef(runId, ref)`.
3. Wire `executor.resume(run)` into [packages/kernel/src/recovery.ts](../../packages/kernel/src/recovery.ts) / `NangoKernel.boot()` and pass `ref` to `executor.cancel(runId, ref)`.
4. Add `ExternalAgentsConfigSchema` (enforcing `{agentId}` + non-empty `agentIds` for `a2a`/`agui`) to `WorkspaceManager` loader.

### Phase 2B — Executors & Poller Implementation
5. Create `packages/domains/executors/` with `shared/{sse,template,ssrf}.ts`, `A2aExecutor`, `AguiExecutor`, `RestExecutor`, and `CliExecutor`.
6. Implement unified `AsyncJobPoller` (`Trigger`) in `packages/runtime/src/triggers/async-poller.ts` and optional signed webhook route `POST /api/webhooks/a2a/:taskId` in `RuntimeGateway`.
7. Add control-plane endpoint `GET/POST /api/external-agents/discover` to inspect discovered A2A AgentCards and skills in UI.

### Phase 4 — ACP Coding Agent
8. Add `AcpExecutor` (`@agentclientprotocol/sdk`) with `workingDir` / `gitWorktree` binding and Diff/Terminal UI renderers.

### Verification Gate
- **Template validation test**: `a2a` / `agui` configs without `{agentId}` or with empty `agentIds` are rejected cleanly at load time.
- **A2A two-stage discovery test**: Public card → `GetExtendedAgentCard` switches active endpoint and exposes private skills; SSRF guard blocks disallowed redirect targets.
- **A2A sleep + HITL + restart test**: Mock A2A server returns `working` → task sleeps → daemon restarts → `AsyncJobPoller` resumes via `external_ref_json` → hits `TASK_STATE_INPUT_REQUIRED` → persists `interaction` → user answers → `SendMessage` completes task and ingests `FilePart` artifact.
- **Deduplication & cancel test**: Simultaneous `GetTask` poll and Push Webhook emit the same `dedupeKey` (exact-once wake); `kernel.cancelTask()` forwards `CancelTask` to remote A2A server.
- **AG-UI & CLI tests**: AG-UI SSE chunks normalize to `CanonicalEvent` and abort cleanly on cancel; `CliExecutor` strips secrets from env and kills process tree on timeout.
