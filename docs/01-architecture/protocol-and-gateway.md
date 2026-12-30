# Protocol & Security Gateway

## CanonicalEvent Envelope
Every executor normalizes upstream events into `CanonicalEvent` while preserving optional `raw`:
- Lifecycle: `run.started`, `step.started`, `run.finished`, `run.failed` (carries optional structured `code`, `title`, `hint`, `statusCode`, `retryable`, `details`)
- Stream & tools: `reasoning.delta`, `reasoning.message`, `text.delta`, `text.message` (carries optional `attachments?: MessageAttachment[]`), `tool.call`, `tool.result`, `policy.denied`
- Coordination: `interaction.requested`, `interaction.resolved`, `plan.updated`, `handoff.completed`, `inbox.injected`, `custom`

## Error Contract
Typed `NangoError(code, message, details?)` with codes: `INVALID_STATE`, `NOT_FOUND`, `POLICY_DENIED`, `APPROVAL_REQUIRED`, `CONCURRENCY_LIMIT`, `UPSTREAM_ERROR`, `ABORTED`, `INTERNAL`. REST errors return `{ code, error }` (`NOT_FOUND` → 404, `POLICY_DENIED` → 403, `INVALID_STATE`/Zod → 400, otherwise 500; auth gate failures → 401 `UNAUTHORIZED`).

## Local & Lightweight Small-Team Auth (`LocalAuthManager`)
- Zero-dependency auth stored in `<data-dir>/auth.json` v2 (default `~/Nango/data/auth.json`; `scrypt` + random salt + `timingSafeEqual` + HMAC-SHA256 tokens carrying `{ sid, uid, iat, exp }` with 7-day TTL—no `better-auth` or extra auth tables).
- Multi-user accounts identified by normalized `email` with minimal `admin` / `member` roles (first account initialized via `/api/auth/setup` is `admin`; see [team-and-distributed-workbench.md](./team-and-distributed-workbench.md)). `admin` manages users, shared credentials, and `PATCH /api/config`; shared workspace assets remain equal-rights; `member` manages only own personal credentials (`ownerUserId`). Pre-created/reset users have `mustChangePassword: true` and are blocked (`403 PASSWORD_CHANGE_REQUIRED`) from all `/api/*` and `/ws` routes until completing `POST /api/auth/change-password`.
- `verifyTokenIdentity()` returns real `{ userId, email, displayName, role, mustChangePassword }` so every REST route and WS connection scopes sessions, tasks, interactions, notifications, personal credentials, and `USER.md` end-to-end.
- Public endpoints: `GET /api/health`, `GET /api/auth/status`, `POST /api/auth/setup`, `POST /api/auth/login`, `POST /api/auth/logout` (logout persists revoked token `sid` + expiry in `auth.json` after verifying HMAC signature, pruning expired entries). `POST /api/auth/change-password` is permitted while `mustChangePassword` is true.
- All other `/api/*` endpoints require a valid HMAC-SHA256 session token (`Authorization: Bearer <token>` or `HttpOnly; SameSite=Strict` cookie `nango_session`). WebSocket upgrades (`/ws`) accept Bearer header, same-origin `HttpOnly` cookie, or a short-lived single-use `?ticket=` from `POST /api/auth/ws-ticket` (30s TTL) — long-lived bearer tokens are never accepted in query strings.
- Core authenticated REST endpoints:
  - Workspace & board: `GET /api/workspace`, `POST /api/workspace/reload`, `GET /api/board`, plus file-first asset CRUD under `/api/workspace/*` (`agents`, `external-endpoints`, `skills`, `kb`, `mcp`, `mcp-groups`, `schedules`, `ssh-hosts`, `data-sources`, including Skill/KB import routes)
  - Session history & export: `GET /api/sessions`, `GET /api/sessions/:id/events` (optional `?afterEventId=` incremental replay; returns `{ session, events, lastEventId, activeTaskId, pendingInteractions }`), `GET /api/sessions/:id/export`, `PATCH/DELETE /api/sessions/:id`
  - Memory: `GET/PUT /api/memory`
  - Blobs & attachments: `POST /api/blobs` (multipart image upload, PNG/JPEG/WebP/GIF ≤ 10 MB, stored content-addressed under `~/Nango/data/blobs/`), `GET /api/blobs/raw` (sandboxed binary download with `nosniff` + `CSP: default-src 'none'; sandbox`), `GET /api/blobs` (redacted text read)
  - Configuration & credentials: `GET/PATCH /api/config` (`~/Nango/space/config/settings.yaml`), `GET/POST /api/credentials`, `PATCH/DELETE /api/credentials/:id` (AES-256-GCM at rest, `keyPreview` only over REST), `POST /api/credentials/unlock`, `POST /api/credentials/probe`, `GET /api/credentials/:id/models`
  - Users & audit (admin-only): `GET/POST /api/auth/users`, `PATCH/DELETE /api/auth/users/:userId`, `POST /api/auth/users/:userId/reset-password` (returns `{ item, tempPassword }`), `GET /api/audit` (queries `audit_log` with optional `category`, `action`, `limit`, `offset`)
  - Domains: MCP Hub (`/api/mcp/*`: health, discovery, market, invoke, resources/prompts/tasks/skills, history), external agents (`GET /api/external-agents`, `POST /api/external-agents/discover`), SSH (`POST /api/ssh-hosts/verify`), data sources (`POST /api/data-sources/test`, table listing), sandbox (`GET /api/sandbox/status`, `POST /api/sandbox/prepare`)

## WebSocket RPC Protocol (`RuntimeGateway` over Hono + `@hono/node-ws`)
- **Client → Server (`WsClientMessageSchema`)**: `ping`, `session.create`, `session.subscribe` (optional `afterEventId`), `run.start` (carries optional `clientRequestId` (≤ 120 chars), `attachments?: MessageAttachment[]` (≤ 5), `strategy`, `workingDir`, `approvalMode`, and read-only `workspaceContext`), `steering.send`, `followup.send`, `interaction.resolve`, `task.cancel`, `task.retry`, `board.get`, `client_tool.result`.
- **Server → Client (`WsServerMessage`)**: `pong`, `rpc.ack`, `event` (`CanonicalEvent`, scoped to sockets subscribed to `event.sessionId`), `workspace.updated`, `mcp.health`, `client_tool.request` (targeted strictly to the owning session's socket for frontend co-editing tools like `propose_page_edit`), `error`.

- **Reconnect catch-up**: `session.subscribe` acks with `{ sessionId, session, board, pendingInteractions, lastEventId }` plus `events` when `afterEventId` is supplied. Events are persisted `run_event` rows for the session (excluding `step.messages`) in insertion order; `lastEventId` is the session-scoped cursor (last replayed event, else the latest persisted one, `null` if none). Without `afterEventId` no events are replayed (the client loads history via `GET /api/sessions/:id/events`). Unpersisted streaming deltas are not replayed. `useNangoChat` keeps the active conversation across reconnects, persists the selected session per user, and resubscribes with its cursor.
- **`run.start` dedupe**: when `clientRequestId` is set, `NangoKernel.submitTask` looks up `task(session_id, client_request_id)` (unique partial index) and creates the task in one transaction; a retry returns the existing task and does not schedule it again. The UI attaches a fresh `clientRequestId` to each send.
- **Per-session approval override**: `run.start.approvalMode` is a temporary chat-toolbar override kept in memory (`RuntimeGateway.sessionApprovalModes`); it never changes agent config. A `run.start` without `approvalMode` clears it. Effective mode resolves as session override → agent `approvalMode` → `auto`.

## Four-Layer Local Capability Security (`SecurityGateway`)
1. **Credential**: Secrets live in the encrypted `CredentialVault`; tools only receive opaque logical-name references, resolved server-side.
2. **Capability**: Per-agent `allowedTools` / `deniedTools` / `allowWrites`.
3. **Policy**: Path jail (`workingDir` / `allowedDirs` / `host.authorized_paths` / default root) + `blockedPaths` + regex `PolicyRule` list from `policies.yaml` + registered domain guards (SSH, shell, SQL, sandbox). SSRF URL checks run inside outbound HTTP clients (MCP Hub, OpenAPI, A2A), not in the gateway.
4. **Approval**: Under `auto`, explicit `requiresApproval`, `critical` risk, or unattended / ungranted write calls return `require_approval`, suspending durably in `interaction`; `never` skips approval but not Layer 1.
