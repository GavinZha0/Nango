# Equal-Rights Small-Team & Distributed Workbench Architecture

> **Scope**: Extending Nango from a single-user local desktop workbench into a lightweight equal-rights shared Linux server and distributed team workbench (5–20 trusted engineers) **without reintroducing V1 RBAC, PostgreSQL, or custom asset-publish protocols**.  
> **Related Specs**: [Workspace & Storage](./workspace-and-storage.md) · [Protocol & Gateway](./protocol-and-gateway.md) · [Credentials & Auth](./credentials-and-auth.md) · [Security & Guardrails](./security-and-guardrails.md)

---

## 1. Positioning & Equal-Rights Boundary

Nango stays a **single-process Node 26 + `node:sqlite` (WAL, `busy_timeout = 5000`)** daemon for both personal desktop usage and small-team internal deployment:

- **Target scale**: 5–20 high-trust engineers/analysts/QA members on an internal network. An AI workbench spends ~99% of wall time waiting on LLM, MCP, network, and DB I/O—WAL mode handles 20 concurrent users easily with zero PostgreSQL deployment burden.
- **Equal-rights model (zero RBAC)**: All authenticated users share identical capabilities over shared assets (`agents/`, `teams/`, `skills/`, `kb/`, `workflows/`, `dashboards/`, `tests/`, `config/`). There are **no** `admin` / `editor` / `viewer` role matrices, **no** `owner_id` columns on assets, and **no** `visibility` filters. The only privileged management action is user account administration (first account manages `users[]` add/disable and plaintext vault unlock in `team` mode).
- **Explicit non-goals**: Multi-tenant SaaS isolation, hierarchical RBAC, Docker-mandatory deployment, PostgreSQL migration, or a bespoke "desktop ↔ central server" asset publishing/versioning protocol.

```mermaid
flowchart LR
    DevA["Dev A Desktop<br/>(Local Daemon :9310)"] -->|"git push / PR"| Git["Team Git Repo<br/>(Shared Assets)"]
    DevB["Dev B Desktop<br/>(Local Daemon :9310)"] -->|"git push / PR"| Git
    Git -->|"git pull --ff-only<br/>+ hot reload"| TeamSrv["Shared Linux Team Server<br/>(Node 26 · deploymentMode: team)"]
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

## 3. Minimal Kernel & Storage User Isolation (Single Ownership Anchor)

To prevent cross-user transcript leakage, task board flooding, approval hijacking, and scheduler starvation while keeping schema bloat at zero, **only one table (`session`) stores `user_id`**.

| Layer | Minimal Isolation Mechanism | Schema / Code Impact |
|---|---|---|
| **SQLite Schema (v2)** | `ALTER TABLE session ADD COLUMN user_id TEXT NOT NULL DEFAULT 'local'` + index `idx_session_user_updated(user_id, updated_at DESC)` | Other 6 tables (`task`, `run`, `run_event`, `interaction`, `inbox`, `outbox`) stay **zero-change** and derive ownership via `session`. |
| **Subtask Inheritance** | `spawn` / `spawnBatch` internal child sessions inherit parent `session.userId` | Background subtasks stay attached to the requesting user's board & notifications. |
| **Ownership Enforcement** | `KernelStore` exposes `assertSessionOwner`, `assertTaskOwner`, `assertInteractionOwner`; `listSessions` and `listTasks` filter by `userId` (`JOIN session`). | Cross-user REST returns `403`; cross-user WS RPC returns `POLICY_DENIED`. |
| **Events & Outbox** | `RunContext.userId`, `EventEnvelope.userId`, and `outbox` payloads carry `userId`. | `RuntimeGateway` filters every WS event strictly by `(userId, sessionId)` and routes `client_tool.request` to the owning socket. |
| **Scheduler Fairness** | `LaneScheduler` supports `maxConcurrentRunsPerUser` (e.g., global `16–32`, per-user `4` in `team` mode; equals global cap in `local` mode). | One user's `plan_execute` fan-out cannot starve the rest of the team. |
| **Personal Memory (P2/P2.5)** | `~/NangoSpace/users/<userId>/USER.md` (gitignored) | Isolates personal preferences/memory while keeping `agents/`, `skills/`, `kb/` shared. |

---

## 4. File-First Shared Assets & Optional Sync Distribution

Nango manages `~/NangoSpace/` purely as **local files without assuming Git**. Assets may originate from local authoring, local directory copies, `npx`/package installs, URLs, or Git repositories. For teams that want cross-machine distribution without a bespoke publish protocol, **Git is supported as an optional sync mechanism**:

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

1. **Host Shell (`run_cmd`)**: Disabled by default (`host.shell.enabled: false`); operators enable it when needed (or lock it with a `deny` rule in `policies.yaml`).
2. **Local FS (`local-fs`)**: Always path-jailed to `~/Nango/space/` + explicitly configured `authorizedPaths`; `~/Nango/data/` is pinned into Layer 1 `blockedPaths` and `config/` / `agents/` stay write-protected.
3. **MCP Transports & Local/LAN Services**: All transports (`stdio`, `streamable-http`, `openapi`) are supported uniformly. Outbound URL guards block non-HTTP(S) schemes and cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`) while **allowing `localhost` and private LAN services** so co-located self-hosted MCP/API servers work out of the box.
4. **Sandbox Backend**: Configured per deployment (`pyodide` WASM default, or container / external sandbox such as `dify-sandbox` on shared servers).

### Unified Credential Vault (Shared + Optional `ownerUserId`)

- **Shared service credentials (`ownerUserId` unset)**: Shared LLM keys, DB accounts, SSH hosts, and MCP tokens accessible to all authenticated members.
- **Personal credentials (`ownerUserId` set)**: Optional per-user scope for personal OAuth 2.1 tokens (e.g., personal GitHub) so one member's agent never acts under another member's identity.
- **Uniform Password-Gated Reveal**: Re-entering login password unlocks plaintext reveal for shared credentials and the user's own personal credentials (300s auto-lock TTL).

### Multi-User Auth (`auth.json`, P2.5)

- Extend `auth.json` from single-user record to `users[]` (first account manages add/disable; business features remain equal-rights).
- Persist revoked token `sid` + expiry (already implemented) and add login rate limiting on `/api/auth/login`.

---

## 6. Implementation Status & Roadmap

### Implemented (Kernel & Gateway Foundation)
- Schema migration **v2**: `session.user_id TEXT NOT NULL DEFAULT 'local'` + `idx_session_user_updated` ([packages/kernel/src/db/schema.ts](../../packages/kernel/src/db/schema.ts)).
- `KernelStore` user-scoped `listSessions` / `listTasks` (`JOIN session`) and `assertSessionOwner` / `assertTaskOwner` / `assertInteractionOwner` ([packages/kernel/src/store.ts](../../packages/kernel/src/store.ts)).
- Subtask `userId` inheritance in `spawn` / `spawnBatch` ([packages/kernel/src/primitives.ts](../../packages/kernel/src/primitives.ts)).
- `RunContext.userId`, `EventEnvelope.userId`, `ToolExecContext.userId`, and `outbox` payload `userId` propagation ([packages/kernel/src/kernel.ts](../../packages/kernel/src/kernel.ts), [packages/runtime/src/agent-loop.ts](../../packages/runtime/src/agent-loop.ts)).
- `LaneScheduler` per-user concurrency fairness (`maxConcurrentRunsPerUser`) ([packages/kernel/src/scheduler.ts](../../packages/kernel/src/scheduler.ts)).
- `SecurityGateway.setDeploymentMode("team")` Layer 1 hard-deny for `run_cmd` ([packages/kernel/src/security.ts](../../packages/kernel/src/security.ts)).
- `LocalAuthManager.verifyTokenIdentity()` and `RuntimeGateway` per-user REST/WS ownership enforcement & event isolation ([packages/runtime/src/gateway/auth.ts](../../packages/runtime/src/gateway/auth.ts), [packages/runtime/src/gateway/server.ts](../../packages/runtime/src/gateway/server.ts)).
- `WorkspaceManager` ignores `.git/`, `artifacts/`, `exports/`, and `node_modules/` during `fs.watch`.

### Follow-Up Work (P2.5 Small-Team MVP → P3 Team-Safe Features → P4 Enhancements)
1. **P2.5 (Small-Team MVP — immediately after P2)**:
   - Multi-user `auth.json` `users[]` (add/disable by first account) + `/api/auth/login` rate limiting + WS first-frame auth / short-lived tickets + controlled CORS.
   - Remote HTTPS OAuth 2.1 PKCE callback (`https://<team-host>/api/oauth/callback` with `state` bound to `userId`).
   - Per-user memory directory (`~/NangoSpace/users/<userId>/USER.md`) + default `.gitignore` template in workspace scaffold.
   - Desktop/Web UI **Server Switcher** (per-server Bearer token, full store reset on switch, `Local` / `Team` badge, hide local `workingDir`).
   - Git sync helpers (`git pull --ff-only` / status / push), optimistic locking (`etag`/`mtime`) for shared-asset saves, and logical-name `credentialRef` default in UI editors.
   - Team-mode vault `ownerUserId` scoping, non-admin `/api/credentials/unlock` gate, dynamic `stdio` MCP lock, SSRF guard, and lightweight Webhook notification channel.
2. **P3 (Built Natively Multi-User-Safe)**:
   - DataSource `slots/<userId>/<datasetName>/` cache isolation, Linux `container` Sandbox option, Canvas private vs shared `Artifact` (`created_by`) + reliable intranet `/s/<token>`, Testing driver-lock queue + `triggered_by`, and team IM channels (Slack / Teams / Email).
3. **P4 (On-Demand Enhancements)**:
   - ACP coding agents (local workbench), `S3CompatibleArtifactStore` + `s3-link` external share, `sqlite-vec` + `FTS5` hybrid search, Agent Teams (`research_review` / `debate`), and optional Tauri v2 shell swap.
