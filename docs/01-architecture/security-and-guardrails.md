# Safety Guardrails & Tool Approval Security

> **Scope**: End-to-end safety pipeline across an agent turn (Ingress → Pre-Tool Gate → Execution Isolation → Tool Output Sanitization → Egress Redaction), consolidated policy model (`policies.yaml`), 2-tier approval (`auto` | `never`), and optional Decision Model moderation.  
> **Related Specs**: [Credentials & Auth](./credentials-and-auth.md) · [MCP Hub & Tool Governance](../03-protocols/mcp-hub.md) · [Always-On Inbox & Outbox](../02-kernel/always-on-inbox-outbox.md)

---

## 1. Pragmatic Security Philosophy (Restraint Over Theater)

There is no such thing as 100% absolute security for a local AI engineering workbench. Security is a partnership between **clean deterministic guardrails**, **user awareness**, and **task scope**.

For a **local-first desktop and equal-rights small-team workbench** (5–20 trusted internal members, not a public multi-tenant B2C chatbot), the real threat model is:
1. **Indirect Prompt Injection (Primary Threat)**: Untrusted external content (web pages, MCP tool responses, GitHub issues, external webhook/inbox payloads) trying to hijack an agent into reading secrets, deleting files, or exfiltrating data.
2. **Accidental Destructive Actions & Secret Leakage**: Model mistakes (`rm -rf`, `DROP TABLE`, writing outside the project directory) or echoing credentials into logs, traces, or shared artifacts.
3. **Shared Linux Host Escape & Cross-User Leakage (`deploymentMode: "team"`)**: On a shared internal server, disabling `run_cmd` alone is not enough—`team` mode enforces four coupled host locks plus two-tier vault gating (see [team-and-distributed-workbench.md](./team-and-distributed-workbench.md)):
   - Hard-deny host `run_cmd` in Layer 1 (`SecurityGateway`, unbypassable even under `approvalMode: "never"`).
   - Restrict `local-fs` writes away from host paths and shared control directories (`config/`, `agents/`).
   - Disable dynamic UI registration of `stdio` MCP servers (allow `streamable-http` / `openapi` or operator-allowlisted `stdio` only).
   - Enforce SSRF protection on `/api/credentials/probe`, HTTP MCP, and OpenAPI calls, and disable plaintext `/api/credentials/unlock` for non-admin accounts.
4. **Content Moderation (Optional / Low Priority)**: Filtering violence, NSFW, or compliance topics on prompts is **off by default** and available as an opt-in hook backed by the fast/decision model (`resolveFastModel()`), avoiding false positives and heavy ML runtime bloat.

### What V2 Simplifies Compared to V1
V1 accumulated 12 pipeline nodes and 6+ scattered lists (`safety_policy` DB table + manual cache, `BUILTIN_TOOL_RISK_MAP`, `APPROVAL_EXEMPT_TOOLS`, and separate per-subsystem guards). V2 consolidates this into:
- **5 clear checkpoints** along one linear request/tool lifecycle.
- **1 file-first policy source** (`~/NangoSpace/config/policies.yaml`, hot-reloaded atomically—no DB table or manual cache invalidation).
- **Declarative binary approval (`requiresApproval: boolean`)** instead of a multi-tier risk matrix (`low` / `high` / `critical`) that drifts out of sync.
- **2 approval modes** (`auto` | `never`) paired with non-bypassable Layer 1 hard invariants.

---

## 2. Five-Checkpoint End-to-End Safety Pipeline

```mermaid
flowchart LR
    In["User / Inbox / Webhook"] --> C1["1. Ingress & Framing<br/>formatInboxAsData() +<br/>optional Input Guard"]
    C1 --> LLM["LLM Reasoning<br/>(agent-loop.ts)"]
    LLM -->|"tool.call"| C2["2. Pre-Tool Gate<br/>SecurityGateway:<br/>Layer 1 Hard Invariants +<br/>Risk + auto/never Approval"]
    C2 -->|"denied (Deny-and-Continue)"| LLM
    C2 -->|"require_approval"| HITL["Persisted interaction<br/>(zero-memory pause)"]
    C2 -->|"allow"| C3["3. Execution Isolation<br/>Offline Sandbox / Path Jail /<br/>Late-Bound Credentials"]
    C3 --> C4["4. Tool Output Sanitizer<br/>Strip Injection Tags +<br/>SecretRedactor + BlobStore"]
    C4 --> LLM
    LLM -->|"final reply / stream"| C5["5. Egress Redaction<br/>SecretRedactor +<br/>optional Decision Model"]
    C5 --> Out["UI / SQLite / Share"]
```

---

## 3. Detailed Design of Each Checkpoint

### Checkpoint 1 — Ingress & Untrusted Data Framing
- **Mandatory Inbox Injection Fence (Always On)**: Every non-interactive trigger (subtask completion, Cron, Heartbeat, Webhook, A2A push) enters via `inbox` and is wrapped by `formatInboxAsData()` as an explicit **untrusted external data** tool result—never concatenated into `system` or `user` instructions.
- **Optional Input Guard (Off by Default for Interactive Chat)**:
  - Lightweight regex/keyword rules in `policies.yaml` (e.g., warn/redact if a user accidentally pastes a live API key into chat).
  - Optional semantic check via `resolveFastModel()` for users who explicitly enable prompt-injection or content moderation on incoming prompts.

### Checkpoint 2 — Pre-Tool Gate (`SecurityGateway` — Single Authority)
Every tool call—built-in, local CLI, MCP, OpenAPI, or unwrapped `call_tool` (Smart Mode)—passes through `SecurityGateway.evaluateToolCall()` in three ordered stages:

#### Stage A: Layer 1 Hard Invariants (Always Enforced — Never Bypassable)
Even under `approvalMode: "never"`, Layer 1 cannot be skipped:
1. **Capability Scope**: Per-agent `allowedTools`, `deniedTools`, `toolGroups`, and `mcpServers`.
2. **Unified Path Jail**:
   - Allowed roots = `task.workingDir` + `grant.allowedDirs` + global `host.authorized_paths` (enforcing `ro` vs `rw` on writes, resolving symlinks on nearest existing ancestor).
   - **Global Sensitive Path Denylist** (borrowed from OpenCode/Claude Code): Hard-block `~/.nango/` (vault & master key), `~/.ssh/`, `~/.aws/`, `~/.gnupg/`, and `.env` credential stores unless explicitly whitelisted by the user.
3. **Policy Rules (Deny-Wins Precedence)**: Rules in `policies.yaml` are evaluated strictly as **`deny > require_approval > allow`**—a broad `allow` rule can never shadow a narrower `deny` or `require_approval` rule.
4. **Pluggable Domain `PreCheck` Hooks**: To keep `packages/kernel` zero-dependency, domain-specific static validators register into `SecurityGateway` at startup:
   - **DataSource**: SQL AST single-statement & read-only / table-allowlist check.
   - **SSH**: Host-key pinning + host command allow/deny regex.
   - **Local Shell (`run_cmd`)**: `host.shell.enabled` check + catastrophic command / secret-file guard.
   - **OpenAPI / MCP HTTP**: SSRF check (block private/link-local IPs & validate every redirect hop).
   - **Sandbox**: Lightweight static scan before running untrusted code.

#### Stage B: Binary Approval Classification (`requiresApproval: boolean`)
Instead of a multi-tier `low`/`high`/`critical` matrix, every tool call resolves cleanly to a single boolean—**needs approval (`true`) or auto-allowed (`false`)**—declared on `ToolDefinition` with optional parameter-level dynamic evaluation:
- **Built-in Tools**: Read-only tools (`read_file`, `find_files`, `grep_files`, `list_ssh_hosts`, `ssh_pull_file`, offline `sandbox`) default to `false`; state-mutating tools (`write_file`, `edit_file`, `run_ssh_command`, `ssh_push_file`, `write_kb_page`) default to `true`.
  - `run_cmd` dynamically sets `false` for simple, non-chained read-only commands (`git status/diff/log`, `ls/dir/pwd`, `rg`, `--version`), and `true` for all other commands.
  - `datasource` sets `true` if AST detects write SQL (or `deny` under read-only policy).
- **MCP Tools**: Derived from MCP annotations (`destructiveHint: true` or `readOnlyHint: false` → `true`; otherwise `false`).
- **OpenAPI Tools**: Derived from HTTP method (`GET`/`HEAD`/`OPTIONS` → `false`; `POST`/`PUT`/`PATCH`/`DELETE` → `true`).

#### Stage C: 2-Tier Approval Mode (`auto` | `never`)
- **`auto` (Default)**:
  - `requiresApproval: false`: runs automatically without interruption.
  - `requiresApproval: true` (or any unattended write / matching `require_approval` policy rule): suspends durably to SQLite `interaction` (zero memory held) and notifies the user via `outbox`.
- **`never` (Autonomous Long-Running Agents)**:
  - Skips HITL approval prompts so background/scheduled agents can run end-to-end without blocking on a human.
  - Layer 1 hard invariants (capability scope, path jail, sensitive path denylist, explicit `deny` rules, SQL/SSH/SSRF/Sandbox prechecks) remain 100% active.
- **Deny-and-Continue (OpenCode Pattern)**: When a tool call is denied by policy or user decision, `agent-loop.ts` records `policy.denied` (for Trace) and returns a structured error `{ isError: true, reason }` to the LLM rather than aborting the entire run, letting the agent self-correct cleanly.

### Checkpoint 3 — Execution Isolation
- **Sandbox**: Pyodide WASM runs in a Node `--permission` subprocess with `enable_network: false`, read-only Parquet mounts, execution timeout, and stripped environment variables.
- **Credentials**: Decrypted only inside the final server-side transport hop via `AuthResolver` (see [credentials-and-auth.md](./credentials-and-auth.md)). Neither sandboxes nor `run_cmd` inherit daemon secrets.

### Checkpoint 4 — Tool Output Sanitization (External Data → LLM)
Applied to external tool outputs (`mcp`, `openapi`, `web_search`):
1. **Injection Tag Neutralization**: Strips/neutralizes framework control tokens (`<system-reminder>`, `<|im_start|>`, `<assistant>`) without corrupting valid JSON payloads.
2. **Earliest Secret Redaction**: Runs `SecretRedactor` so any accidentally echoed token is scrubbed before entering the LLM context or `run_event`.
3. **Blob Externalization**: Outputs > 8 KB automatically spill to content-addressed `BlobStore`; only a bounded preview + `blobRef` enters context.

### Checkpoint 5 — Egress Redaction & Optional Output Review
- **Always-On `SecretRedactor`**: Scrubs active decrypted credential values and high-confidence secret patterns from streamed text, persisted `run_event`, logs, and published read-only share snapshots.
- **Optional Decision Model Review (Off by Default)**: If enabled in `policies.yaml`, runs `resolveFastModel()` as a lightweight structured classifier (`generateObject`) on final outputs for compliance/content moderation—zero extra ML sidecar required.

---

## 4. Open-Source Patterns Adopted vs. Deliberately Skipped

| Source | Adopted into Nango v2 | Deliberately Skipped (Restraint) |
|---|---|---|
| **OpenCode** | Deny-wins rule ordering (`deny > require_approval > allow`), sensitive-path denylist (`~/.ssh`, `~/.aws`, `~/.nango`), **Deny-and-Continue** structured errors | Complex multi-level glob DSL UI before real need |
| **Claude Code** | Ergonomic `auto` mode (read-only shell auto-downgraded to `low`) + optional auxiliary classifier via `resolveFastModel()` | Relying on LLM classifiers as a replacement for deterministic Layer 1 jails |
| **Holon** | Strict `formatInboxAsData()` untrusted-data framing for all async/external wake events | — |
| **LlamaFirewall** | Conceptual separation: deterministic fast checks (AST/path/regex) first, optional semantic model check second | Bundling heavy local PyTorch/BERT PromptGuard sidecars in the desktop installer |

---

## 5. Single Consolidated Policy Config (`~/NangoSpace/config/policies.yaml`)

Instead of 6 scattered lists, user-configurable safety settings live in one human-readable YAML file (auto-reloaded by `WorkspaceManager`):

```yaml
defaultAllowWrites: false
blockedPaths:
  - "~/.nango"
  - "~/.ssh"
  - "~/.aws"
rules:
  - toolPattern: "^delete_file$"
    action: require_approval
    reason: "Deleting files requires confirmation"
  - toolPattern: "^ssh_.*$"
    action: require_approval
    reason: "Remote SSH actions require confirmation"
guardrails:
  sanitizeExternalOutputs: true     # Checkpoint 4 (default: true)
  redactSecrets: true               # Checkpoints 4 & 5 (default: true)
  inputModeration: false            # Checkpoint 1 Decision Model (default: false)
  outputModeration: false           # Checkpoint 5 Decision Model (default: false)
```

---

## 6. Implementation Status & Roadmap

### Already Implemented (P0 – P1.3 + Kernel Hardening)
- `SecurityGateway` with Layer 1 capability allow/deny, symlink-safe path jail (`workingDir` + `allowedDirs` + `authorizedPaths ro/rw` + `defaultRoot`), default `blockedPaths` (`~/.nango`, `~/.ssh`, `~/.aws`, `~/.gnupg`) + `policies.yaml` `blockedPaths`, write-protected workspace control directories (`config/`, `agents/`), `run_cmd` sensitive-path guard, `deploymentMode: "team"` Layer 1 `run_cmd` hard-deny, full grant replacement on hot-reload (`replaceGrants`), strict **`deny > require_approval > allow`** precedence, fail-closed `defaultAllowWrites: false` for unregistered agents, and 2-tier `approvalMode` (`auto` | `never`) ([packages/kernel/src/security.ts](../../packages/kernel/src/security.ts)).
- Child-process environment stripping (safe baseline allowlist only) in `LocalFsToolProvider` (`run_cmd`) and `McpHubToolProvider` (`stdio` transport, injecting only the server's own credential env var).
- Mandatory `formatInboxAsData()` untrusted framing ([packages/kernel/src/inbox-outbox.ts](../../packages/kernel/src/inbox-outbox.ts)).
- Parallel multi-tool persisted HITL approvals with fail-closed decision checks, immediate `streamText` halt on `ask`/`waitFor` suspension, and `policy.denied` Trace events ([packages/runtime/src/agent-loop.ts](../../packages/runtime/src/agent-loop.ts)).
- `resolveFastModel()` ready for optional Decision Model moderation ([packages/runtime/src/llm/provider.ts](../../packages/runtime/src/llm/provider.ts)).

### Follow-Up Work (P1.4 – P3)
1. **P1.4**: Add pluggable `PreCheckHook` registration and wire global `SecretRedactor` into logs + `agent-loop.ts`.
2. **P2**: Add external tool output tag sanitizer (Checkpoint 4), dynamic read-only downgrade / destructive escalation for `run_cmd`, and SSRF precheck hook for MCP HTTP / OpenAPI.
3. **P3**: Register domain `PreCheck` hooks for SQL AST, SSH policy, and Sandbox static scan; wire optional `inputModeration` / `outputModeration` toggles to `resolveFastModel()`.
