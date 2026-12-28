# Equal-Rights Small-Team & Distributed Workbench Architecture

> **Scope**: Extending Nango from a single-user local desktop workbench into a lightweight equal-rights shared Linux server and distributed team workbench (1–20 trusted engineers) **without reintroducing V1 RBAC, PostgreSQL, or custom asset-publish protocols**.  
> **Related Specs**: [Workspace & Storage](./workspace-and-storage.md) · [Protocol & Gateway](./protocol-and-gateway.md) · [Credentials & Auth](./credentials-and-auth.md) · [Security & Guardrails](./security-and-guardrails.md)

---

## 1. Positioning & Equal-Rights Boundary

Nango stays a **single-process Node 26 + `node:sqlite` (WAL, `busy_timeout = 5000`)** daemon for both personal desktop usage and small-team internal deployment:

- **Target scale**: 1–20 high-trust engineers/analysts/QA members on an internal network. An AI workbench spends ~99% of wall time waiting on LLM, MCP, network, and DB I/O—WAL mode handles 20 concurrent users easily with zero PostgreSQL deployment burden.
- **Equal-rights workspace with minimal `admin` / `member` split**: All authenticated users share identical capabilities over shared workspace assets (`agents/`, `teams/`, `skills/`, `kb/`, `workflows/`, `dashboards/`, `tests/`). There are **no** hierarchical RBAC matrices, **no** `owner_id` columns on shared assets, and **no** `visibility` filters. Only two minimal roles exist in `auth.json` (`admin` / `member`, with the first initialized account defaulting to `admin`): `admin` manages user accounts (pre-add with temporary password, reset password, disable, delete), shared credentials (create/update/delete/plaintext unlock), and server config (`PATCH /api/config`); `member` reads masked shared credentials/config and manages only their own personal credentials (`ownerUserId`).
- **Explicit non-goals**: Multi-tenant SaaS isolation, hierarchical RBAC, Docker-mandatory deployment, PostgreSQL migration, or a bespoke "desktop ↔ central server" asset publishing/versioning protocol.

```mermaid
flowchart LR
    DevA["Dev A Desktop<br/>(Local Daemon :9310)"] -->|"git push / PR"| Git["Team Git Repo<br/>(Shared Assets)"]
    DevB["Dev B Desktop<br/>(Local Daemon :9310)"] -->|"git push / PR"| Git
    Git -->|"git pull --ff-only<br/>+ hot reload"| TeamSrv["Shared Linux Team Server<br/>(Node 26 · Config-Driven)"]
    DevA -.->|"Server Switcher<br/>(Bearer Token + WS)"| TeamSrv
    DevB -.->|"Server Switcher<br/>(Bearer Token + WS)"| TeamSrv
```

---

## 2. Distributed Workbench Topology & Server Switcher

Because `packages/ui` communicates strictly over HTTP REST + WebSocket (`CanonicalEvent` + `client_tool` RPC), the **same desktop/web UI** switches between environments:

- **Default**: Local daemon (`http://127.0.0.1:9310`).
- **Team server**: Internal HTTPS endpoint (e.g. `https://nango.team.internal`).

Key client/server rules when switching servers (P2.5):

1. **Per-server Bearer tokens (no cross-site cookie reliance)**: `SameSite=Strict` cookies do not work across origins when a local Desktop/Vite UI connects to a remote HTTPS host. Store `{ id, name, baseUrl, token }` per server and send `Authorization: Bearer <token>` with controlled server CORS.
2. **Safe WebSocket authentication**: Avoid putting long-lived tokens in `?token=` query strings behind HTTPS reverse proxies (where they leak into access logs). Use first-frame WS `auth` messages or short-lived single-use tickets (30s TTL).
3. **Clean context switch**: Switching servers MUST clear frontend Zustand caches (sessions, board, workspace snapshot, co-editing drafts) and reconnect the WebSocket to the new host.
4. **Visible environment indicator**: Display an unambiguous `Local` vs `Team (<host>)` badge in the header and hide local-only `workingDir` directory pickers when connected to a remote Linux server.

---

## 3. Shared vs. User-Isolated vs. Per-Task Boundaries

To prevent cross-user transcript leakage, task board flooding, approval hijacking, connection thrashing, and credential leakage while keeping zero RBAC bloat, every subsystem follows one strict three-tier boundary:

| Subsystem | Shared (Equal-Rights, No `userId`) | User-Isolated (`userId` Required) |
|---|---|---|
| **Workspace (`~/Nango/space/`)** | `agents/`, `teams/`, `skills/`, `kb/`, `workflows/`, `dashboards/`, `tests/`, `config/mcp.json`, `config/policies.yaml`, `config/settings.yaml` | Personal memory `users/<userId>/USER.md`, analytics cache `~/Nango/data/cache/datasource/slots/<userId>/` |
| **Auth (`~/Nango/data/auth.json`)** | Public `/api/health` | User credentials (`users[]`), session tokens, `displayName(userId)`, password re-verification on `/api/credentials/unlock` |
| **Credentials (`credentials.enc`)** | Shared service credentials (`ownerUserId` unset) | Personal credentials (`ownerUserId` set): `list`, `resolveSecret` (fail-closed), `update`, `delete`, and `unlockAll` all enforce `ownerUserId === userId`. Uniqueness is `(name, ownerUserId ?? "")`; logical-name lookup prefers the caller's personal credential and falls back to shared. |
| **Kernel SQLite (`nango.db`)** | `NangoKernel` singleton, global `maxConcurrentRuns` | `session.user_id` (single ownership anchor for `task`, `run`, `run_event`, `interaction`, `inbox`, `outbox`), `mcp_tool_history.user_id`, and `LaneScheduler.maxConcurrentRunsPerUser` |
| **MCP Hub Runtime** | Pooled connection per `serverId` for shared credentials; incremental per-server FTS5 index (`upsertServer`/`removeServer`) | Pooled connection per `serverId::userId` for personal credentials (`isPersonal: true`); per-`(agentId, userId)` Smart Mode allowed-tool scope |
| **Gateway & WebSocket** | `workspace.updated` broadcast | Every `/api/sessions/*`, `/api/board`, `/api/mcp/history/*`, WS RPC, WS event stream (`socketUsers === ownerUserId`, fail-closed), and `client_tool` routing |

### Minimal Kernel Ownership Anchor

| Layer | Minimal Isolation Mechanism | Schema / Code Impact |
|---|---|---|
| **SQLite Schema (v2 & v4)** | `session.user_id` (`idx_session_user_updated`) and `mcp_tool_history.user_id` (`idx_mcp_history_lookup`) | `task`, `run`, `run_event`, `interaction`, `inbox`, `outbox` derive ownership via `JOIN session`. |
| **Subtask Inheritance** | `spawn` / `spawnBatch` internal child sessions inherit parent `session.userId` | Background subtasks stay attached to the requesting user's board & notifications. |
| **Ownership Enforcement** | `KernelStore` exposes `assertSessionOwner`, `assertTaskOwner`, `assertInteractionOwner`; `listSessions` and `listTasks` filter by `userId`. | Cross-user REST returns `403`; cross-user WS RPC returns `POLICY_DENIED`. |
| **Events & Outbox** | `RunContext.userId`, `EventEnvelope.userId`, `CapabilityGrant.userId`, and `outbox` payloads carry `userId`. | `RuntimeGateway` filters every WS event strictly by `(userId, sessionId)` and routes `client_tool.request` to the owning socket. |
| **Scheduler Fairness** | `LaneScheduler` supports `maxConcurrentRunsPerUser` (configurable per server). | One user's `plan_execute` fan-out cannot starve the rest of the team. |

---

## 4. File-First Shared Assets & Optional Sync Distribution

Nango manages `~/Nango/space/` purely as **local files without assuming Git**. Assets may originate from local authoring, local directory copies, `npx`/package installs, URLs, or Git repositories. For teams that want cross-machine distribution without a bespoke publish protocol, **Git is supported as an optional sync mechanism**:

### 4.1 What Goes in Git vs. Stays Local

- **Tracked in team Git repo**: `agents/`, `teams/`, `skills/`, `kb/`, `workflows/`, `dashboards/`, `tests/`, `config/mcp.json`, `config/datasources.yaml`, `config/ssh.yaml`, `config/policies.yaml`.
- **Excluded via `.gitignore`**: `config/settings.yaml` (local shell/path tuning), `users/<userId>/USER.md`, `artifacts/`, `exports/`.
- **Watcher noise guard**: `WorkspaceManager` already ignores `.git/`, `artifacts/`, `exports/`, and `node_modules/` to prevent reload storms during `git pull`.

### 4.2 Single Write Source of Truth (Avoid Dirty-Tree Conflicts)

- **Recommended (GitOps one-way pull)**: Developers author, debug, and test assets on their local Nango workbench → `git push` (or PR merge) → the shared Linux server workspace pulls via `git pull --ff-only` (button or webhook) and atomically hot-reloads.
- **Alternative (server-side edits)**: If online edits on the shared server are enabled, save operations must use optimistic concurrency and auto `git commit & push` rather than leaving dirty uncommitted trees on both ends.

### 4.3 Cross-Machine Credential Portability

`CredentialVault` generates random local IDs (`crd_...`). If a developer commits `credentialRef: "crd_abc123"` into Git, teammates and the Linux server will not have that ID. Therefore:

> **CONTRACT**: Shared workspace files (`agents/*.md`, `mcp.json`, `datasources.yaml`, `ssh.yaml`) MUST reference credentials by **stable logical name** (e.g., `team-openai`, `prod-pg-ro`), which `CredentialVault.resolveSecret(idOrName)` resolves locally on each machine/server.

---

## 5. Configuration-Driven Security Baseline (No Hardcoded `local` vs `team` Mode Split)

Nango intentionally does **not** hardcode a `deploymentMode: "local" | "team"` fork in kernel code—a single developer may run Nango on their own personal Linux dev server with full host shell and local MCP access, while a 10-person shared server may keep host shell off and use an isolated container sandbox. Instead, one unified server model adapts via explicit operator configuration:

1. **Host Shell (`run_cmd`)**: Controlled by `host.shell.enabled` in `settings.yaml` (default in `CONFIG_DEFAULTS`: `false`); operators can enable it explicitly on personal machines or keep it disabled / locked with a `deny` rule in `policies.yaml` on shared servers.
2. **Local FS (`local-fs`)**: Always path-jailed to `~/Nango/space/` (or the task `workingDir`) + explicitly configured `host.authorized_paths`; `~/Nango/data/` is pinned into Layer 1 `blockedPaths` and `config/` / `agents/` stay write-protected.
3. **MCP Transports & Local/LAN Services**: All transports (`stdio`, `streamable-http`, `openapi`) are supported uniformly. Outbound URL guards block non-HTTP(S) schemes and cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`) while **allowing `localhost` and private LAN services** so co-located self-hosted MCP/API servers work out of the box.
4. **Sandbox Backend**: Configured per deployment via `sandbox.mode` (`wasm` Pyodide default, or `opensandbox` backed by OpenSandbox `code-interpreter` on personal/shared servers).

### Unified Credential Vault (Shared + Optional `ownerUserId`)

- **Shared service credentials (`ownerUserId` unset)**: Shared LLM keys, DB accounts, SSH hosts, and MCP tokens accessible to all authenticated members.
- **Personal credentials (`ownerUserId` set)**: Optional per-user scope for personal OAuth 2.1 tokens (e.g., personal GitHub) so one member's agent never acts under another member's identity.
- **Uniform Password-Gated Reveal**: Re-entering the caller's own login password unlocks plaintext reveal for 300s (`admin` unlocks shared credentials + own personal credentials; `member` unlocks only own personal credentials).

### Multi-User Auth (`auth.json` v2, Gate G — Implemented)

- `auth.json` stores `users[]` keyed by normalized `email` with minimal `admin` / `member` roles (first account is `admin`; shared workspace assets remain equal-rights; `admin` manages users, shared credentials, and `PATCH /api/config`; `member` manages own personal credentials).
- Admin-created and password-reset users carry `mustChangePassword: true` and are blocked (`403 PASSWORD_CHANGE_REQUIRED`) from all `/api/*` and `/ws` routes until changing their temporary password via `POST /api/auth/change-password`. Changing password, resetting password, or disabling a user advances `tokenValidAfter` to immediately invalidate older tokens.
- WebSockets authenticate via `Authorization: Bearer`, same-origin `HttpOnly` cookie, or short-lived single-use `?ticket=` from `POST /api/auth/ws-ticket` (30s TTL) — long-lived bearer tokens are rejected in query strings.

---

## 6. Implementation Status & Roadmap

### Implemented (Kernel, Gateway, Vault & MCP Hub Foundation)
- Schema migrations **v2 & v4**: `session.user_id` (`idx_session_user_updated`) and `mcp_tool_history.user_id` (`idx_mcp_history_lookup`) ([packages/kernel/src/db/schema.ts](../../packages/kernel/src/db/schema.ts)).
- `KernelStore` user-scoped `listSessions` / `listTasks` (`JOIN session`), `assertSessionOwner` / `assertTaskOwner` / `assertInteractionOwner`, and user-scoped `mcp_tool_history` CRUD ([packages/kernel/src/store.ts](../../packages/kernel/src/store.ts)).
- Subtask `userId` inheritance in `spawn` / `spawnBatch` ([packages/kernel/src/primitives.ts](../../packages/kernel/src/primitives.ts)).
- End-to-end `userId` propagation across `RunContext`, `EventEnvelope`, `CapabilityGrant`, `ToolExecContext`, LLM resolver, and `outbox` payloads.
- `LaneScheduler` per-user concurrency fairness (`maxConcurrentRunsPerUser`) ([packages/kernel/src/scheduler.ts](../../packages/kernel/src/scheduler.ts)).
- `CredentialVault` fail-closed `ownerUserId` isolation across `list`, `create`, `update`, `delete`, `resolveSecret` (`(name, ownerUserId)` personal-first lookup), and `unlockAll` ([packages/runtime/src/credentials/vault.ts](../../packages/runtime/src/credentials/vault.ts)).
- `McpHubToolProvider` shared vs per-user (`serverId::userId`) connection pooling, incremental per-server FTS5 indexing, stale connection cleanup on delete/disable, and per-request dynamic token injection ([packages/domains/mcp-hub/src/index.ts](../../packages/domains/mcp-hub/src/index.ts)).
- Multi-user `auth.json` v2 (`email` login, `admin`/`member` roles, pre-add & password reset with server-enforced `mustChangePassword`, `tokenValidAfter` revocation, per-user `verifyPassword` on `/api/credentials/unlock`, `admin`-only `PATCH /api/config` and shared credential mutations, and single-use 30s `/api/auth/ws-ticket` replacing `?token=`) ([packages/runtime/src/gateway/auth.ts](../../packages/runtime/src/gateway/auth.ts), [packages/runtime/src/gateway/server.ts](../../packages/runtime/src/gateway/server.ts)).
- `WorkspaceManager` ignores `.git/`, `artifacts/`, `exports/`, and `node_modules/` during `fs.watch`.
- Container sandbox backend via `sandbox.mode: opensandbox` (OpenSandbox `code-interpreter`).
- Per-user `users/<userId>/USER.md` memory and per-user DuckDB `slots/<userId>/` cache ([packages/runtime/src/memory/store.ts](../../packages/runtime/src/memory/store.ts), [packages/domains/datasource/src/parquet-cache.ts](../../packages/domains/datasource/src/parquet-cache.ts)).

### Follow-Up Work (P2.5 Remaining → P3 Team-Safe Features → P4 Enhancements)
1. **P2.5 (Remaining Small-Team MVP items)**:
   - `/api/auth/login` rate limiting and controlled CORS for remote cross-origin clients.
   - Remote HTTPS OAuth 2.1 PKCE callback (`https://<team-host>/api/oauth/callback` with `state` bound to `userId`).
   - Default `.gitignore` template in workspace scaffold.
   - Desktop/Web UI **Server Switcher** (per-server Bearer token, full store reset on switch, remote server indicator, hide local `workingDir` picker on remote hosts).
   - Optional Git sync helpers (`git pull --ff-only` / status / push), optimistic locking (`etag`/`mtime`) for concurrent shared-asset saves (e.g. `config/mcp.json`), and logical-name `credentialRef` default in UI editors.
   - Configurable `maxConcurrentRuns` / `maxConcurrentRunsPerUser` wired from `settings.yaml` into `NangoKernel`, and lightweight Webhook notification channel.
2. **P3 (Built Natively Multi-User-Safe)**:
   - Canvas private vs shared `Artifact` (`created_by`) + reliable intranet `/s/<token>`, Testing driver-lock queue + `triggered_by`, and team IM channels (Slack / Teams / Email).
3. **P4 (On-Demand Enhancements)**:
   - ACP coding agents (local workbench), `S3CompatibleArtifactStore` + `s3-link` external share, `sqlite-vec` + `FTS5` hybrid search, Agent Teams (`research_review` / `debate`), and optional Tauri v2 shell swap.
