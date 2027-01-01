# Credentials Vault & Multi-Protocol Authentication Architecture

> **Scope**: Unified secret storage (`CredentialVault`), runtime authentication resolution (`AuthResolver`), password-gated UI reveal, and end-to-end secret isolation across every Nango subsystem (LLM, External Agents, MCP Hub, OpenAPI/REST, DataSources, SSH, Sandbox, Object Storage/S3, Delivery Channels, and Testing).  
> **Related Specs**: [Protocol & Gateway](./protocol-and-gateway.md) · [MCP Hub & Tool Governance](../03-protocols/mcp-hub.md) · [Workspace & Storage](./workspace-and-storage.md)

---

## 1. Positioning & Core Security Invariants

`CredentialVault` is the **single source of truth** for all secrets in Nango. No subsystem may read secrets from `.env` files, store plaintext in SQLite, or embed keys in `~/Nango/space/` config files.

Seven non-negotiable invariants govern the entire system:

1. **Zero Visibility to Agents & LLMs**: Plaintext secrets never enter system prompts, conversation messages, `WorkspaceContext`, `tool.call` arguments, `run_event`, or `BlobStore`. Agents only ever see opaque `credentialRef` logical names (e.g. `team-openai`, `prod-pg-ro`) or public metadata.
2. **Server-Side Late Binding Only**: Decryption happens strictly inside the local Node daemon at the final transport boundary (HTTP request header, DB driver connect, SSH handshake, S3 signer, or `stdio` child env)—never passed through generic tool parameters.
3. **Password-Gated Human Reveal**: By default, all APIs and UI views return `PublicCredentialRecord` with masked `keyPreview` (e.g. `…a4f9`, `PEM Key`). Viewing plaintext requires explicit password re-verification with a short auto-lock TTL (default `300s`) and zero browser storage (`localStorage` / `sessionStorage` forbidden), scoped strictly to shared credentials and the caller's own `ownerUserId` personal credentials.
4. **Zero Leakage into Logs & Errors**: `sanitizeExternalOutput()` scrubs active decrypted secret values (longest-first) from tool outputs, external agent output, memory writes, and selected REST responses. Planned: key-name redaction (`authorization`, `x-api-key`, `password`, `token`, `privateKey`) for structured logs and HTTP error envelopes.
5. **Strict Sandbox & Local Shell Isolation**: Code execution sandboxes (Pyodide WASM / OpenSandbox container) and `run_cmd` shell sessions **never** inherit vault secrets or master keys, and Layer 1 path-jail rules block access to `~/Nango/data/` (including `.master.key` and `credentials.enc`).
6. **Service-Type & Owner-Scoped Isolation**: Consumers resolve credentials with an `allowedServiceTypes` filter (today: LLM → `llm`, external agents → `agent`, MCP → `mcp`, OpenAPI → `openapi`/`mcp`; SSH and data source routes resolve by owner only; planned: Web-Auto tests limited to `testing`). Optional `ownerUserId` marks personal credentials (e.g., personal OAuth 2.1 tokens / API keys) with fail-closed enforcement; uniqueness is `(name, ownerUserId ?? "")`, and logical-name lookup resolves the caller's personal credential first before falling back to a shared credential (`ownerUserId` unset).
7. **Encryption at Rest**: Secrets are encrypted with **AES-256-GCM** in `~/Nango/data/credentials.enc` (`0600`). The master key currently comes from `FileMasterKeyProvider` (`~/Nango/data/.master.key`, `0600`); OS Keychain (Electron `safeStorage`) and systemd `LoadCredential` providers are planned.

---

## 2. Unified Architecture

```mermaid
flowchart TD
    UI["UI Credentials View (masked keyPreview only)"]
    UI -->|"GET /api/credentials"| GW["RuntimeGateway (LocalAuthManager Gate)"]
    UI -->|"POST /api/credentials/unlock (re-verify password, 300s TTL)"| GW

    subgraph Daemon["Local Node Daemon (Server-Side Only — Never Exposed to LLM / Sandbox)"]
        GW --> Vault["CredentialVault (AES-256-GCM · ~/Nango/data/credentials.enc)"]
        MK["MasterKeyProvider (File 0600 · OS Keychain planned)"] --> Vault
        Vault --> Resolver["AuthResolver (Static · Client Creds · OAuth 2.1 PKCE refresh · Token Server; SigV4 · mTLS planned)"]
        Resolver --> Redactor["sanitizeExternalOutput (Tool Output · REST · Memory)"]

        Resolver --> LLM["LLM Providers (OpenAI / Anthropic / Compatible)"]
        Resolver --> MCP["MCP Hub & OpenAPI (stdio env / HTTP headers / query)"]
        Resolver --> ExtAgent["External Agents (A2A / AG-UI / REST)"]
        Resolver --> DB["DataSources (PG / MySQL / MariaDB / Vertica)"]
        Resolver --> SSH["SSH Hosts (Password / PEM Private Key)"]
        Resolver --> S3["ArtifactStorage & Share (S3 / MinIO / R2 / OSS)"]
        Resolver --> Notify["DeliveryChannels (Slack / Teams / Email / Webhook)"]
        Resolver --> Test["Web-Auto Testing (serviceType='testing' ONLY)"]
    end
```

---

## 3. Service Scope Matrix

Every credential carries an immutable `serviceType` (code enum: `llm`, `mcp`, `openapi`, `agent`, `datasource`, `ssh`, `testing`, `notification`, `voice`, `other`) so consumers can enforce scope boundaries at lookup time. Rows marked *(planned)* are not wired yet:

| `serviceType` | Consumers | Typical `authType` | Transport Injection Point | Isolation Rule |
|---|---|---|---|---|
| `llm` | `llm/provider.ts` | `api_key`, `bearer_token`, `none` | AI SDK provider client headers | Never selectable by MCP, tools, or tests |
| `agent` | `ExternalAgentHub` (`A2aExecutor`, `AguiExecutor`, `RestExecutor`) | `bearer_token`, `api_key`, `oauth2_pkce`, `oauth_client`, `token_server` | Upstream HTTP/SSE headers | Bound per external agent config |
| `mcp` | `McpHubToolProvider` | `api_key`, `bearer_token`, `oauth2_pkce`, `oauth_client`, `token_server` (`mtls`, `exec_auth` planned) | `Streamable HTTP` headers or `stdio` child env | Injected only for the owning server |
| `openapi` | OpenAPI tools in MCP Hub | `api_key`, `bearer_token`, `basic_auth`, `oauth2_pkce`, `oauth_client`, `token_server` | Mapped via OpenAPI `securitySchemes` (Header / Query / Cookie) | Domain-pinned + SSRF protected |
| `datasource` | `DataSourceToolProvider` | `basic_auth` (user/pass) | Native DB driver connect options (`pg`, `mysql2`, `vertica`) | Never passed into DuckDB/Parquet or Pyodide |
| `ssh` | `SshToolProvider` | `private_key` (PEM + passphrase), `basic_auth` | `ssh2` client handshake | Strict host-key pinning; never printed in output |
| `sandbox` *(planned; OpenSandbox uses `sandbox.opensandbox.api_key_ref`)* | Remote container sandbox | `api_key`, `bearer_token` | Sandbox control API header | Local Pyodide WASM needs no secret; sandbox code never sees vault |
| `storage` *(planned)* | `S3CompatibleArtifactStore` | `aws_sigv4` (`accessKeyId` + `secretAccessKey` + optional `sessionToken`) | AWS SDK v4 request signer | Scoped to bucket/prefix; public share uses static snapshots or presigned URLs |
| `notification` *(planned consumer)* | `OutboxDispatcher` channels | `bearer_token`, `api_key`, `basic_auth` (SMTP) | Slack / Teams / Webhook / SMTP client | Never readable by agents |
| `testing` *(planned consumer)* | Web-Auto suite variables | `basic_auth`, `api_key`, `bearer_token` | Closure-scoped browser login steps only | Earliest sanitization on output; blocked in assertions & LLM Judge |
| `website` *(planned)* | Browser tools for chat agents (`browser_act` with `secretRef`) | `basic_auth`, `api_key` | Daemon fills the element through its own browser connection; never via CLI argv, env, or files | Bound to `metadata.origins`; only filled into an element whose frame origin matches; secret fields only into password inputs |

---

## 4. Storage Format & Master Key Management

### 4.1 Selective Field Encryption
`CredentialVault` splits every credential into:
- **Public metadata** (plaintext JSON, safe for UI display & routing): `id`, `name`, `serviceType`, `authType`, `provider`, plus `metadata` (`apiProtocol`, `baseUrl`, `headerName`, `queryParamName`, `envName`, `username`, `clientId`, `authUrl`, `tokenUrl`, `scopes`, `tokenField`, `ttlSec`, `expiresAt`, `ownerUserId`, `agentIds`, `description`, `keyPreview`, `origins` for `website` credentials).
- **Encrypted secret payload** (`ciphertext: "v1:<ivHex>:<authTagHex>:<dataB64>"` using AES-256-GCM with fresh 96-bit random IV per write): `key`, `token`, `password`, `privateKey`, `passphrase`, `clientSecret`, `accessToken`, `refreshToken`, `clientKeyPem`, `secret`.

### 4.2 Master Key Abstraction (`MasterKeyProvider`)
- **Planned — Desktop Production (Electron)**: `OsKeychainMasterKeyProvider` wraps a 32-byte random master key using OS-native encryption (`safeStorage` → macOS Keychain / Windows DPAPI).
- **Current default (all deployments)**: `FileMasterKeyProvider` generates and stores `<data-dir>/.master.key` (default `~/Nango/data/.master.key`) with file permissions `0600` using atomic write-and-rename (planned: systemd `LoadCredential` / external KMS on Linux servers).
- **Zero Repo/Workspace Secrets & Logical-Name References**: `~/Nango/space/` files (`config/mcp.json`, `agents/*.md`, `config/datasources.yaml`, `config/ssh.yaml`) are safe to commit to Git and MUST reference credentials by **stable logical name** (e.g., `credentialRef: "team-openai"`, `prod-pg-ro`) rather than machine-local random `crd_...` IDs, ensuring seamless portability across developer desktops and the shared team server.

---

## 5. Multi-Protocol Authentication (`AuthResolver`)

To avoid duplicating OAuth refresh logic or header formatting across MCP Hub, OpenAPI, and External Agents, runtime auth flows live in a single **`AuthResolver`** service backed by `CredentialVault` ([packages/runtime/src/credentials/auth-resolver.ts](../../packages/runtime/src/credentials/auth-resolver.ts)). It returns `{ headers, queryParams, env, isPersonal }`; LLM, SSH, and data source consumers currently read `CredentialVault.resolveSecret()` directly.

### 5.1 Static Authentication Modes
| `authType` | Secret Fields | Resolution Behavior |
|---|---|---|
| `none` | *(none)* | No auth header/env injected |
| `api_key` | `key` | Injects into `queryParamName`, else `headerName`, else `Authorization: Bearer`; also `stdio` `envName` (default `MCP_API_KEY`) |
| `bearer_token` | `token` | Injects `Authorization: Bearer <token>` |
| `basic_auth` | `password` (+ public `username`) | Injects `Authorization: Basic <base64(user:pass)>` or passes to DB/SSH driver |
| `private_key` | `privateKey`, optional `passphrase` | Passed directly to SSH client in memory (read from the vault by SSH routes, not `AuthResolver`) |
| `aws_sigv4` *(planned)* | `secretAccessKey`, optional `sessionToken` (+ public `accessKeyId`, `region`) | Passed to S3-compatible SDK signer |

### 5.2 Dynamic Authentication Modes

1. **OAuth 2.1 PKCE (`oauth2_pkce`) — Interactive User Authorization**
   - Implemented today: stored `accessToken` injection, pre-expiry refresh via `refreshToken` + `tokenUrl`, and a `generatePkcePair()` helper. The interactive authorization flow below (client registration, browser launch, callbacks) is planned.
   - Supports enterprise priority order: **Pre-registered Client** → **CIMD** → **DCR**.
   - Opens system browser to `authorizeUrl` with mandatory `code_challenge_method=S256`.
   - Callback handling supports both modes:
     - **Local desktop**: ephemeral loopback listener (`http://127.0.0.1:<port>/oauth/callback`).
     - **Shared team Linux server**: HTTPS server callback (`https://<team-host>/api/oauth/callback`) with cryptographic `state` bound to the authenticating `userId`, storing the resulting token under `ownerUserId` to prevent cross-user impersonation.
   - Exchanges the code for `accessToken` + `refreshToken` + `expiresAt`, and persists them encrypted into `CredentialVault`.
   - **Pre-expiry Auto-Refresh**: Before every outbound request, `AuthResolver` checks `expiresAt - 60s`. If expiring, it refreshes under a **per-credential single-flight lock** (`Map<credentialId, Promise>`) so concurrent tool calls never trigger duplicate refresh storms.
2. **OAuth 2.1 Client Credentials (`oauth_client`)**
   - Exchanges `clientId` + `clientSecret` at `tokenUrl` in the background, caches `accessToken` in memory until expiry (default TTL 300s when `expires_in` is absent), and auto-refreshes under the same single-flight lock.
3. **Token Server (`token_server`) — Enterprise Legacy API Ticket Exchange**
   - `POST`s to the configured `tokenUrl` (stored secret sent as `Authorization: Bearer`), reads the token from `tokenField` (fallback `token` / `access_token`), and uses `expires_in` or `ttlSec` (default 300s). Custom methods/body templates are planned.
   - Caches the resulting short-lived token in memory until expiry, allowing seamless integration with legacy corporate APIs without manual token pasting.
4. **Planned — Mutual TLS & Custom CA (`mtls`, present in the schema but not yet resolved)**
   - Attaches decrypted `clientCertPem` / `clientKeyPem` (and optional custom CA bundle) to Node `undici` / HTTPS agents for intranet MCP, A2A, OpenAPI, and DB endpoints.
5. **Planned — Allowlisted Exec Auth (`exec_auth`, Opt-in Enterprise Escape Hatch)**
   - Runs a user-configured local binary with fixed arguments and timeout to obtain a short-lived token (e.g., corporate SSO CLI).
   - **Hard Constraints**: Strictly configured by the human user in Settings/Credentials UI (never writable by agents or workspace files), executed with stripped environment variables, and stdout scrubbed from all logs.

---

## 6. Leakage Prevention Across All 7 Surfaces

| Attack / Leakage Surface | Concrete Defense Mechanism |
|---|---|
| **1. UI & Shared State (`WorkspaceContext`)** | `GET /api/credentials` only returns `PublicCredentialRecord` (`keyPreview`). Co-editing `sanitizeDraft()` (`packages/ui/src/store/coediting.ts`) redacts `apiKey`, `password`, `token`, `privateKey`, `secret` keys before sending snapshots to the LLM. |
| **2. Human Viewing in UI** | Requires re-entering the local login password (`POST /api/credentials/unlock` or single-entry reveal). Plaintext lives only in React component memory, auto-clears after the returned `ttlSec` (`300s`), and is never saved to `localStorage`. |
| **3. LLM Context & Tool Arguments** | Tools accept only `credentialRef` IDs—never raw secrets. Agents cannot call `CredentialVault` directly; there is no "read_credential" tool. |
| **4. SQLite (`run_event`) & `BlobStore`** | `sanitizeExternalOutput()` scrubs active secret values from tool outputs and external agent output before persisting `tool.result`; `run.failed` redaction is planned. |
| **5. Logs & Error Stacks** | Planned: structured logger redaction of sensitive field names (`*.token`, `*.password`, `*.authorization`, `*.apiKey`) and known secret values. Probe/connect routes never log secrets. |
| **6. Sandboxes & Local Shell (`run_cmd`)** | Pyodide WASM / OpenSandbox sandboxes get no daemon secrets; host `run_cmd` children use an allowlisted env (`buildSafeChildEnv`). `SecurityGateway` path jail blocks `~/Nango/data/` and `~/.nango/`. |
| **7. Automated Testing Suites** *(planned)* | Only Web-Auto may bind `serviceType: "testing"` credentials; earliest sanitization strips secret values before screenshots/DOM/logs reach assertions or the LLM Judge. |

---

## 7. Implementation Status & Roadmap

### Already Implemented
- `CredentialVault` with AES-256-GCM selective field encryption, `0600` atomic persistence, `keyPreview` masking, `MasterKeyProvider` interface + `FileMasterKeyProvider`, fail-closed `ownerUserId` isolation, and `allowedServiceTypes` filtering ([packages/runtime/src/credentials/vault.ts](../../packages/runtime/src/credentials/vault.ts)).
- `AuthResolver` for `none`, `api_key`, `bearer_token`, `basic_auth`, `oauth_client`, `oauth2_pkce` (stored token + refresh), and `token_server`, with per-credential single-flight token cache ([packages/runtime/src/credentials/auth-resolver.ts](../../packages/runtime/src/credentials/auth-resolver.ts)); `sanitizeExternalOutput()` secret/control-tag scrubber ([packages/runtime/src/guardrails/sanitize.ts](../../packages/runtime/src/guardrails/sanitize.ts)).
- Password-gated unlock endpoint (`POST /api/credentials/unlock`) returning `ttlSec: 300`, re-verified per user via `LocalAuthManager.verifyPassword(password, userId)`: `admin` unlocks shared + own personal credentials, while `member` unlocks only own personal credentials. Shared credential create/update/delete routes are restricted to `admin` ([packages/runtime/src/gateway/routes/credentials.ts](../../packages/runtime/src/gateway/routes/credentials.ts)).
- Server-side LLM connectivity probe (`POST /api/credentials/probe`) and stored-credential model listing (`GET /api/credentials/:id/models`) without logging secrets.

### Follow-Up Work (P1.4 – P4)
1. **P1.4 (Desktop Security Hardening)**:
   - Implement `OsKeychainMasterKeyProvider` in `apps/desktop` (Electron `safeStorage`).
   - Add single-credential reveal (`POST /api/credentials/:id/reveal`).
   - Wire secret redaction into logger and error envelopes.
2. **P2 (Multi-Protocol `AuthResolver`)**:
   - Expand `CredentialServiceTypeSchema` (`storage`, `sandbox`) and `CredentialAuthTypeSchema` (`aws_sigv4`, `exec_auth`); resolve `mtls`.
   - Add the interactive OAuth 2.1 PKCE authorization flow (loopback / server callback, CIMD / DCR).
3. **P3–P4 (Domain Consumers & Enterprise Auth)**:
   - Wire `DataSource`, `SSH`, `S3CompatibleArtifactStore` (`aws_sigv4`), `DeliveryChannel`, and `Web-Auto` (`serviceType: "testing"` isolation) to `AuthResolver` with service-type enforcement tests.
   - Add `mtls` / custom CA and allowlisted `exec_auth` on demand.
