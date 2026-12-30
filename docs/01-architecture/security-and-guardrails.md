# Safety Guardrails & Tool Approval Security

> **Scope**: End-to-end safety pipeline across an agent turn (Ingress → Pre-Tool Gate → Execution Isolation → Tool Output Sanitization → Egress Redaction), consolidated policy model (`policies.yaml`), 13-checkpoint Guardrail Map & Audit UI, sensitive-data & privacy rules engine, 2-tier approval (`auto` | `never`), and planned Decision Model moderation.
> **Related Specs**: [Credentials & Auth](./credentials-and-auth.md) · [MCP Hub & Tool Governance](../03-protocols/mcp-hub.md) · [Always-On Inbox & Outbox](../02-kernel/always-on-inbox-outbox.md)

---

## 1. Pragmatic Security Philosophy (Restraint Over Theater)

There is no such thing as 100% absolute security for a local AI engineering workbench. Security is a partnership between **clean deterministic guardrails**, **user awareness**, and **task scope**.

For a **local-first desktop and equal-rights small-team workbench** (1–20 trusted internal members, not a public multi-tenant B2C chatbot), the real threat model is:
1. **Indirect Prompt Injection (Primary Threat)**: Untrusted external content (web pages, MCP tool responses, GitHub issues, external webhook/inbox payloads) trying to hijack an agent into reading secrets, deleting files, or exfiltrating data.
2. **Accidental Destructive Actions & Secret Leakage**: Model mistakes (`rm -rf`, `DROP TABLE`, writing outside the project directory) or echoing credentials into logs, traces, or shared artifacts.
3. **Shared Linux Host Escape & Cross-User Leakage (shared servers)**: There is no hardcoded `local` vs `team` mode; operators harden a shared server through configuration (see [team-and-distributed-workbench.md](./team-and-distributed-workbench.md)):
   - Host `run_cmd` is only registered when `host.shell.enabled` is `true` (default: `false`; enable explicitly in `settings.yaml` when desired, or add a `deny` rule in `policies.yaml` on shared servers).
   - `local-fs` is always path-jailed (`~/Nango/data/` and sensitive home dirs blocked; `config/`, `agents/`, and `skills/` write-protected).
   - Outbound HTTP (MCP Hub, OpenAPI, A2A) blocks non-HTTP(S) schemes and cloud metadata hosts while allowing localhost/LAN.
   - Plaintext `/api/credentials/unlock` is password-gated per user (`admin` unlocks shared + own personal credentials; `member` unlocks only own personal credentials); shared credential mutations and `PATCH /api/config` are restricted to `admin`.
4. **Content Moderation (Planned / Low Priority)**: Filtering violence, NSFW, or compliance topics on prompts is a planned opt-in hook backed by a fast/decision model, avoiding false positives and heavy ML runtime bloat.

### What V2 Simplifies Compared to V1
V1 accumulated 12 pipeline nodes and 6+ scattered lists (`safety_policy` DB table + manual cache, `BUILTIN_TOOL_RISK_MAP`, `APPROVAL_EXEMPT_TOOLS`, and separate per-subsystem guards). V2 consolidates this into:
- **5 clear checkpoints** along one linear request/tool lifecycle.
- **1 file-first policy source** (`~/Nango/space/config/policies.yaml`, hot-reloaded atomically—no DB table or manual cache invalidation).
- **Declarative per-tool metadata** on `ToolDefinition` (`isWrite`, `requiresApproval`, `riskLevel: low | high`) instead of scattered risk maps and exemption lists.
- **2 approval modes** (`auto` | `never`) paired with non-bypassable Layer 1 hard invariants.

---

## 2. Five-Checkpoint End-to-End Safety Pipeline

```mermaid
flowchart LR
    In["User / Inbox / Webhook"] --> C1["1. Ingress & Framing<br/>formatInboxAsData() +<br/>planned Input Guard"]
    C1 --> LLM["LLM Reasoning<br/>(harness/agent-loop.ts)"]
    LLM -->|"tool.call"| C2["2. Pre-Tool Gate<br/>SecurityGateway:<br/>Layer 1 Hard Invariants +<br/>Risk + auto/never Approval"]
    C2 -->|"denied (Deny-and-Continue)"| LLM
    C2 -->|"require_approval"| HITL["Persisted interaction<br/>(zero-memory pause)"]
    C2 -->|"allow"| C3["3. Execution Isolation<br/>Offline Sandbox / Path Jail /<br/>Late-Bound Credentials"]
    C3 --> C4["4. Tool Output Sanitizer<br/>Strip Injection Tags +<br/>SecretRedactor + BlobStore"]
    C4 --> LLM
    LLM -->|"final reply / stream"| C5["5. Egress Redaction<br/>SecretRedactor (partial) +<br/>planned Decision Model"]
    C5 --> Out["UI / SQLite / Share"]
```

---

## 3. Detailed Design of Each Checkpoint

### Checkpoint 1 — Ingress & Untrusted Data Framing
- **Mandatory Inbox Injection Fence (Always On)**: Every non-interactive trigger (subtask completion, Cron, Heartbeat, Webhook, A2A push) enters via `inbox` and is wrapped by `formatInboxAsData()` as an explicit **untrusted external data** tool result—never concatenated into `system` or `user` instructions.
- **Input Sensitive Data Protection (`ingress.sensitive`)**: Scans interactive user prompts (`run.start`, `followup.send`, `steering.send`) before task persistence and model invocation for pasted vault secrets, common credential formats (`sk-...`, `AKIA...`, `ghp_...`, JWT, PEM private keys), and `input`-scoped privacy rules (`policies.yaml:guardrails.sensitive`), supporting `warn`, `redact` (default), or `block` actions and recording `guardrail.hit` audit events with redacted previews only.
- **Planned: Optional Input Moderation (`ingress.moderation`, Off by Default)**: Semantic check via a dedicated decision model for harmful content moderation.

### Checkpoint 2 — Pre-Tool Gate (`SecurityGateway` — Single Authority)
Every tool call—built-in, local CLI, MCP, OpenAPI, or unwrapped `call_tool` (Smart Mode)—passes through `SecurityGateway.evaluateToolCall()` ([packages/kernel/src/security.ts](../../packages/kernel/src/security.ts)) in this order: capability lists → path jail → registered `hard` guards → policy rules + `policy` guards → approval mode.

#### Stage A: Layer 1 Hard Invariants (Always Enforced — Never Bypassable)
Even under `approvalMode: "never"`, Layer 1 cannot be skipped:
1. **Capability Scope**: Per-agent `allowedTools` / `deniedTools` are enforced in the gateway; `toolGroups` / `mcpServers` scope which tools are bundled for the agent.
2. **Unified Path Jail** (checks `path`, `targetPath`, `from`, `to`, `cwd` args):
   - Allowed roots = `~/Nango/space/` (`defaultRoot`, `rw`) + `task.workingDir` (`rw`) + `grant.allowedDirs` + global `host.authorized_paths` (enforcing `ro` vs `rw` on writes, resolving symlinks on nearest existing ancestor; most specific root wins and `ro` beats `rw` on equal specificity).
   - **Global Sensitive Path Denylist** (borrowed from OpenCode/Claude Code): Pinned, non-removable blocks on `~/Nango/data/` (plus the configured `--data-dir`), `~/.nango/`, `~/.ssh/`, `~/.aws/`, `~/.gnupg/`, extended by `policies.yaml` `blockedPaths`.
   - Workspace control directories `config/`, `agents/`, and `skills/` are write-protected; `run_cmd` commands referencing blocked paths or credential files are denied.
3. **Policy Rules (Deny-Wins Precedence)**: Rules in `policies.yaml` are evaluated strictly as **`deny > require_approval > allow`**—a broad `allow` rule can never shadow a narrower `deny` or `require_approval` rule.
4. **Pluggable Domain Guards**: To keep `packages/kernel` zero-dependency and keep tool-specific rules near their domains, each `ToolProvider` optionally implements `guards(): ToolPolicyGuard[]` (declaring `id`, `stage: "hard" | "policy"`, and its `checkpoint` from `SECURITY_CHECKPOINTS` in [packages/shared/src/security-map.ts](../../packages/shared/src/security-map.ts)). `createRuntime` registers every provider's guards via `registerProviderGuards()` ([packages/runtime/src/guardrails/index.ts](../../packages/runtime/src/guardrails/index.ts)):
   - **`sql-hard` / `sql-policy`** (`packages/domains/datasource/src/guard.ts`): Data source binding, SQL AST single-statement + read-only + table allow/deny check; write SQL requires approval.
   - **`ssh-hard` / `ssh-policy`** (`packages/domains/ssh/src/guard.ts`): SSH host binding + host command allow/deny policy (host-key pinning is enforced by the SSH client, not the gateway); non-read-only `run_ssh_command` requires approval.
   - **`shell-policy`** (`packages/domains/local-fs/src/guard.ts`): Non-read-only `run_cmd` commands require approval.
   - **`sandbox-hard`** (`packages/domains/sandbox/src/guard.ts`): Python static scan before running code in the WASM sandbox (skipped for `opensandbox` mode and JavaScript).
   - **`memory-poisoning-hard` / `memory-poisoning`** (`packages/runtime/src/memory/provider.ts`): Tainted shared `MEMORY.md` writes are enforced at `stage: "hard"` (never bypassed by `approvalMode: "never"`), while untainted unattended writes remain at `stage: "policy"` so explicit `never`-mode agents still operate.
   - **MCP `trustInstructions` admin gate** (`packages/runtime/src/gateway/routes/workspace.ts`): Only `admin` users may enable or change `trustInstructions` on MCP server configs; untrusted server instructions are never injected into system prompts.
   - `host.shell.enabled` is enforced by `LocalFsToolProvider` (tool not registered when disabled); SSRF URL checks live in `packages/kernel/src/net-guard.ts` (`assertSafeOutboundUrl` / `safeFetch`) and block non-HTTP(S) schemes and cloud metadata hosts while allowing localhost/LAN. Cross-origin redirects are rejected when a request carries a body (preventing OAuth `client_secret` exfiltration on 307/308) or credential/auth headers (such as `Authorization`, `Cookie`, or `X-API-Key`), and non-credential cross-origin redirects strip all headers outside a safe allowlist (`accept`, `accept-language`, `content-type`, `user-agent`). Note: `safeFetch` performs DNS lookup before `fetch` without custom socket pinning; DNS rebinding between lookup and connect is an accepted residual risk under the 1–20 trusted-team threat model.

#### Stage B: Approval Classification (`isWrite` + `requiresApproval` + `riskLevel`)
Each `ToolDefinition` declares `isWrite`, `requiresApproval`, and `riskLevel` (`low` / `high` / `critical`), with parameter-level dynamic evaluation by `policy` guards. Under `auto`, a call needs approval when `requiresApproval` is `true`, risk is `critical`, a `require_approval` rule/guard matches, or it is a write / `high`-risk call that is unattended or the agent lacks `allowWrites`:
- **Built-in Tools**: Read-only tools (`read_file`, `list_dir`, `find_files`, `grep_files`, KB/memory reads, sandbox) are `low`; `write_file`, `edit_file`, `run_cmd`, and `write_kb_page` are writes; `run_skill_script_on_ssh` and `ssh_upload_file` always set `requiresApproval: true`.
  - `run_cmd` / `run_ssh_command`: the `shell-policy` guard requires approval for anything other than simple read-only commands.
  - Data source tools: `sql-policy` requires approval for write SQL; `sql-hard` denies violations of read-only / table policy.
- **MCP Tools**: Derived from MCP annotations (`destructiveHint: true` → `critical` + `requiresApproval`; `readOnlyHint: false` → write / `high`; otherwise `low`).
- **OpenAPI Tools**: Derived from HTTP method (`GET`/`HEAD`/`OPTIONS` → `low`; `DELETE` → `critical` + `requiresApproval`; `POST`/`PUT`/`PATCH` → write / `high`).

#### Stage C: 2-Tier Approval Mode (`auto` | `never`)
The effective mode resolves as: per-session override (chat toolbar → WS `run.start.approvalMode`, held in memory by `RuntimeGateway`, never written to agent config) → agent `approvalMode` (agent YAML) → `auto`.
- **`auto` (Default)**:
  - `requiresApproval: false`: runs automatically without interruption.
  - Calls needing approval (see Stage B): suspend durably to SQLite `interaction` (zero memory held) and notify the user via `outbox`.
- **`never` (Autonomous Long-Running Agents)**:
  - Skips HITL approval prompts so background/scheduled agents can run end-to-end without blocking on a human.
  - Layer 1 hard invariants (capability scope, path jail, sensitive path denylist, explicit `deny` rules, `hard` domain guards) remain 100% active; `require_approval` rules and `policy` guards are skipped.
- **Deny-and-Continue (OpenCode Pattern)**: When a tool call is denied by policy or user decision, `agent-loop.ts` records `policy.denied` (for Trace) and returns a structured `ToolError` (`code: "POLICY_DENIED" | "APPROVAL_DENIED"`) via `toToolModelOutput()` (`error-json`) rather than aborting the run; the run stops after `maxConsecutiveToolErrors` (default 3, `policies.yaml`).

### Checkpoint 3 — Execution Isolation
- **Sandbox**: Pyodide WASM (`sandbox.mode: wasm`, default) runs in a Node `--permission` subprocess (read access only to the runtime/worker dirs) with IPC Parquet mounts, RSS + timeout guards, and a stripped environment; `opensandbox` mode delegates to an OpenSandbox container.
- **Credentials**: Decrypted only inside the final server-side transport hop via `AuthResolver` (see [credentials-and-auth.md](./credentials-and-auth.md)). Neither sandboxes nor `run_cmd` inherit daemon secrets.

### Checkpoint 4 — Tool Output Sanitization (External Data → LLM)
Applied to every tool output in the agent loop via `sanitizeExternalOutput()` ([packages/runtime/src/guardrails/sanitize.ts](../../packages/runtime/src/guardrails/sanitize.ts)):
1. **Injection Tag Neutralization**: Replaces framework control tags (`<system-reminder>`, `<system>`, `<assistant>`, `<user>`, `<|im_start|>`, `<|im_end|>`) with `[filtered]` inside string values, preserving JSON structure. Shared with `MemoryStore` (`hasControlTag()`).
2. **Earliest Secret Redaction**: Replaces active decrypted vault secret values (longest-first) with `[REDACTED]` before entering the LLM context or `run_event`.
3. **Blob Externalization**: Tool results > 8 KB automatically spill to content-addressed `BlobStore` ([packages/kernel/src/db/blobs.ts](../../packages/kernel/src/db/blobs.ts)); only a bounded preview + `blobRef` is stored inline.

### Checkpoint 5 — Egress Redaction & Optional Output Review
- **Sensitive Data & Secret Redaction**: Active vault secret values (always on, non-disableable) plus enabled `output`-scoped privacy rules (presets with checksum validators, custom regex with save-time and load-time ReDoS self-test in [packages/runtime/src/guardrails/privacy.ts](../../packages/runtime/src/guardrails/privacy.ts), compiled and cached per config snapshot via `WeakMap`, and keyword lists) are scrubbed across live streamed LLM `text.delta` / `reasoning.delta` via the hold-back stream redactor ([packages/runtime/src/guardrails/stream-redactor.ts](../../packages/runtime/src/guardrails/stream-redactor.ts), capped at 256 chars), persisted messages, session exports (`/api/sessions/:id/export`), external agent output, memory writes, MCP REST responses, and `GET /api/blobs` text reads. Opt-in `tool_result`-scoped rules run exclusively in `ToolInvoker`'s `sanitizeOutput` (skipping `image-data.data` base64 payloads). Input rules cover `run.start`, `steering.send`, `followup.send`, and `interaction.resolve` answers; hits without an active `run` (including blocked inputs) are recorded in the `security_audit_event` table. Note: custom regex ReDoS validation runs against 4 bounded probe strings (catching common nested-quantifier patterns, though not a formal proof for arbitrary regexes; editing rules is restricted to `admin` users, and invalid/unsafe rules edited manually in `policies.yaml` are dropped on reload and surfaced on the Guardrails Map).
- **Planned (G5, Off by Default)**: Optional decision-model input/output content moderation (`guardrails.moderation.input` / `output`) using a lightweight structured classifier on a fast/decision model—zero extra ML sidecar required.

---

## 4. Open-Source Patterns Adopted vs. Deliberately Skipped

| Source | Adopted into Nango v2 | Deliberately Skipped (Restraint) |
|---|---|---|
| **OpenCode** | Deny-wins rule ordering (`deny > require_approval > allow`), sensitive-path denylist (`~/.ssh`, `~/.aws`, `~/.nango`), **Deny-and-Continue** structured errors | Complex multi-level glob DSL UI before real need |
| **Claude Code** | Ergonomic `auto` mode (read-only shell commands auto-allowed) + planned optional auxiliary classifier | Relying on LLM classifiers as a replacement for deterministic Layer 1 jails |
| **Holon** | Strict `formatInboxAsData()` untrusted-data framing for all async/external wake events | — |
| **LlamaFirewall** | Conceptual separation: deterministic fast checks (AST/path/regex) first, optional semantic model check second | Bundling heavy local PyTorch/BERT PromptGuard sidecars in the desktop installer |

---

## 5. Single Consolidated Policy Config (`~/Nango/space/config/policies.yaml`)

Instead of 6 scattered lists, user-configurable safety settings live in one human-readable YAML file (auto-reloaded by `WorkspaceManager`):

```yaml
defaultAllowWrites: false           # fail-closed writes for agents without a grant
maxConsecutiveToolErrors: 3         # Deny-and-Continue cutoff (1–20)
blockedPaths:                       # added to pinned defaults (~/Nango/data, ~/.nango, ~/.ssh, ~/.aws, ~/.gnupg)
  - "~/.kube"
rules:
  - toolPattern: "^delete_file$"
    action: require_approval
    reason: "Deleting files requires confirmation"
  - toolPattern: "^ssh_.*$"
    action: require_approval
    reason: "Remote SSH actions require confirmation"
guardrails:
  sensitive:
    secretDetection:                # user input only; vault secrets are always masked on tool_result/output
      enabled: true
      action: redact                # warn | redact | block
    rules:
      - id: cn-mobile
        name: Mainland China Mobile
        preset: cn_mobile           # built-in preset (cn_mobile, intl_phone, cn_id_card, bank_card, email, ipv4, credential_format)
        scopes: [output]            # input | tool_result | output
        action: mask                # mask | block (block allowed for input-only rules)
        replacement: "[PHONE]"
        maxMatchLength: 16
        enabled: true
  # Planned (G5, not yet implemented):
  # moderation:
  #   input: { enabled: false, action: block }
  #   output: { enabled: false, mode: post_check }
```

---

## 6. Implementation Status & Roadmap

### Already Implemented (P0 – P1.3 + Kernel Hardening)
- `SecurityGateway` with Layer 1 capability allow/deny, symlink-safe path jail (`workingDir` + `allowedDirs` + `authorizedPaths ro/rw` + `defaultRoot`), pinned `blockedPaths` (`~/Nango/data` + configured data dir, `~/.nango`, `~/.ssh`, `~/.aws`, `~/.gnupg`) + `policies.yaml` `blockedPaths`, write-protected workspace control directories (`config/`, `agents/`), `run_cmd` sensitive-path guard, `registerGuard` hard/policy domain guards, full grant replacement on hot-reload (`replaceGrants`), strict **`deny > require_approval > allow`** precedence, fail-closed `defaultAllowWrites: false` for unregistered agents, and 2-tier `approvalMode` (`auto` | `never`) with per-session override ([packages/kernel/src/security.ts](../../packages/kernel/src/security.ts)).
- Domain guards owned by their `ToolProvider.guards()` implementations (`sql-hard`, `sql-policy`, `ssh-hard`, `ssh-policy`, `shell-policy`, `sandbox-hard`, `memory-poisoning`) and registered automatically via `registerProviderGuards()` ([packages/runtime/src/guardrails/index.ts](../../packages/runtime/src/guardrails/index.ts)), backed by the 13-checkpoint catalog (`SECURITY_CHECKPOINTS` in [packages/shared/src/security-map.ts](../../packages/shared/src/security-map.ts)) with a catalog drift test ([packages/runtime/tests/guardrails-catalog.test.ts](../../packages/runtime/tests/guardrails-catalog.test.ts)). Unified outbound SSRF guard `assertSafeOutboundUrl` / `safeFetch` ([packages/kernel/src/net-guard.ts](../../packages/kernel/src/net-guard.ts)) with encoded IP / IPv4-mapped IPv6 normalization, DNS resolution check, and manual redirect re-check across MCP Hub, OpenAPI, Executors, AuthResolver, and credential probing.
- Checkpoint 4 tool output sanitizer ([packages/runtime/src/guardrails/sanitize.ts](../../packages/runtime/src/guardrails/sanitize.ts)) and Checkpoint 5 hold-back stream redactor ([packages/runtime/src/guardrails/stream-redactor.ts](../../packages/runtime/src/guardrails/stream-redactor.ts)) plus > 8 KB `BlobStore` externalization.
- Child-process environment stripping (safe baseline allowlist only) in `LocalFsToolProvider` (`run_cmd`) and `McpHubToolProvider` (`stdio` transport, injecting only the server's own credential env var).
- Mandatory `formatInboxAsData()` untrusted framing ([packages/kernel/src/inbox-outbox.ts](../../packages/kernel/src/inbox-outbox.ts)).
- Parallel multi-tool persisted HITL approvals with fail-closed decision checks, immediate `streamText` halt on `ask`/`waitFor` suspension, and `nodeId`/`guardId`-attributed `policy.denied` and approval `interaction.requested` audit events ([packages/runtime/src/harness/agent-loop.ts](../../packages/runtime/src/harness/agent-loop.ts), [packages/kernel/src/store/history.ts](../../packages/kernel/src/store/history.ts)).
- Guardrails Map, Audit, and Sensitive Rules UI & API (`GET /api/security/map`, `GET /api/security/audit`, `GET/PUT /api/security/guardrails` with comment-preserving `policies.yaml` round-trip & 409 optimistic concurrency, `POST /api/security/privacy/test` in [packages/runtime/src/gateway/routes/security.ts](../../packages/runtime/src/gateway/routes/security.ts); `/guardrails` 5-stage Map + drawer rule editor + Audit tab in [packages/ui/src/components/guardrails/GuardrailsView.tsx](../../packages/ui/src/components/guardrails/GuardrailsView.tsx)).

### Follow-Up Work
1. Wire secret/privacy redaction into server logs and share snapshots.
2. Add optional Decision Model moderation (`ingress.moderation` / `egress.moderation`) when needed (G5).
