# Protocol & Security Gateway

## CanonicalEvent Envelope
Every executor normalizes upstream events into `CanonicalEvent` while preserving optional `raw`:
- Lifecycle: `run.started`, `step.started`, `run.finished`, `run.failed` (carries optional structured `code`, `title`, `hint`, `statusCode`, `retryable`, `details`)
- Stream & tools: `reasoning.delta`, `reasoning.message`, `text.delta`, `text.message` (carries optional `attachments?: MessageAttachment[]`), `tool.call`, `tool.result`, `policy.denied`
- Coordination: `interaction.requested`, `interaction.resolved`, `plan.updated`, `handoff.completed`, `inbox.injected`, `custom`

## Error Contract
Typed `NangoError(code, message, details?)` with codes: `INVALID_STATE`, `NOT_FOUND`, `POLICY_DENIED`, `APPROVAL_REQUIRED`, `CONCURRENCY_LIMIT`, `ABORTED`, `INTERNAL`.

## Local & Lightweight Small-Team Auth (`LocalAuthManager`)
- Zero-dependency auth stored in `<AppData>/nango/auth.json` (`scrypt` + random salt + `timingSafeEqual` + HMAC-SHA256 tokens—no `better-auth` or extra auth tables).
- Default single-user mode (`user_id = 'local'`); `verifyTokenIdentity()` returns `{ userId, displayName }` so every REST route and WS connection carries identity end-to-end. Optional **equal-rights small-team mode** (see [team-and-distributed-workbench.md](./team-and-distributed-workbench.md)) extends `auth.json` to `users[]` with zero RBAC/visibility; kernel isolation is anchored strictly on `session.user_id`, `LaneScheduler` `maxConcurrentRunsPerUser`, `(userId, sessionId)` WS routing, and Layer 1 `run_cmd` denial under `deploymentMode: "team"`.
- Public endpoints: `GET /api/health`, `GET /api/auth/status`, `POST /api/auth/setup`, `POST /api/auth/login`, `POST /api/auth/logout` (logout persists revoked token `sid` + expiry in `auth.json` after verifying HMAC signature, pruning expired entries).
- All other `/api/*` endpoints and `/ws` require a valid HMAC-SHA256 session token (`Authorization: Bearer <token>`, `HttpOnly; SameSite=Strict` cookie `nango_session`, or `?token=` query param for browser WebSockets).
- Core authenticated REST endpoints:
  - Workspace & board: `GET /api/workspace`, `POST /api/workspace/reload`, `GET /api/board`
  - Session history & export: `GET /api/sessions`, `GET /api/sessions/:id/events`, `GET /api/sessions/:id/export`
  - Blobs & attachments: `POST /api/blobs` (multipart image upload, PNG/JPEG/WebP/GIF ≤ 10 MB, stored content-addressed under `~/Nango/data/blobs/`), `GET /api/blobs/raw` (sandboxed binary download with `nosniff` + `CSP: default-src 'none'; sandbox`), `GET /api/blobs` (redacted text read)
  - Configuration & credentials: `GET/PATCH /api/config` (`~/Nango/space/config/settings.yaml`), `GET/POST/PATCH/DELETE /api/credentials` (AES-256-GCM at rest, `keyPreview` only over REST)

## WebSocket RPC Protocol (`RuntimeGateway` over Hono + `@hono/node-ws`)
- **Client → Server (`WsClientMessageSchema`)**: `ping`, `session.create`, `session.subscribe`, `run.start` (carries optional `attachments?: MessageAttachment[]`, `workingDir`, `approvalMode`, and read-only `workspaceContext`), `steering.send`, `followup.send`, `interaction.resolve`, `task.cancel`, `task.retry`, `board.get`, `client_tool.result`.
- **Server → Client (`WsServerMessage`)**: `pong`, `rpc.ack`, `event` (`CanonicalEvent`, scoped to sockets subscribed to `event.sessionId`), `workspace.updated`, `client_tool.request` (targeted strictly to the owning session's socket for frontend co-editing tools like `propose_page_edit`), `error`.

## Four-Layer Local Capability Security (`SecurityGateway`)
1. **Credential**: Secrets live in OS Keychain / env; tools only receive opaque references.
2. **Capability**: Per-agent `allowedTools` / `deniedTools` / `allowWrites`.
3. **Policy**: `workingDir` path jail + regex `PolicyRule` list (later SQL AST / SSH / SSRF / CSP).
4. **Approval**: Unattended or background write calls always return `require_approval`, suspending durably in `interaction`.
