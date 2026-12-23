# Credentials Vault & Multi-Protocol Authentication Architecture

> **Scope**: Unified secret storage (`CredentialVault`), runtime authentication resolution (`AuthResolver`), password-gated UI reveal, and end-to-end secret isolation across every Nango subsystem (LLM, External Agents, MCP Hub, OpenAPI/REST, DataSources, SSH, Sandbox, Object Storage/S3, Delivery Channels, and Testing).  
> **Related Specs**: [Protocol & Gateway](./protocol-and-gateway.md) · [MCP Hub & Tool Governance](../03-protocols/mcp-hub.md) · [Workspace & Storage](./workspace-and-storage.md)

---

## 1. Positioning & Core Security Invariants

`CredentialVault` is the **single source of truth** for all secrets in Nango. No subsystem may read secrets from `.env` files, store plaintext in SQLite, or embed keys in `~/NangoSpace/` config files.

Seven non-negotiable invariants govern the entire system:

1. **Zero Visibility to Agents & LLMs**: Plaintext secrets never enter system prompts, conversation messages, `WorkspaceContext`, `tool.call` arguments, `run_event`, or `BlobStore`. Agents only ever see opaque `credentialRef` logical names (e.g. `team-openai`, `prod-pg-ro`) or public metadata.
2. **Server-Side Late Binding Only**: Decryption happens strictly inside the local Node daemon at the final transport boundary (HTTP request header, DB driver connect, SSH handshake, S3 signer, or `stdio` child env)—never passed through generic tool parameters.
3. **Password-Gated Human Reveal (Disabled for Non-Admins in Team Mode)**: By default, all APIs and UI views return `PublicCredentialRecord` with masked `keyPreview` (e.g. `…a4f9`, `PEM Key`). Viewing plaintext requires explicit password re-verification with a short auto-lock TTL (default `300s`) and zero browser storage (`localStorage` / `sessionStorage` forbidden). Under `deploymentMode: "team"`, `POST /api/credentials/unlock` is disabled for non-admin accounts so members cannot dump shared team credentials.
4. **Zero Leakage into Logs & Errors**: Structured logs, HTTP error envelopes, and upstream error messages run through a `SecretRedactor` that scrubs sensitive keys (`authorization`, `x-api-key`, `password`, `token`, `privateKey`) and active decrypted secret values (longest-first).
5. **Strict Sandbox & Local Shell Isolation**: Code execution sandboxes (Pyodide WASM / local / Docker) and `run_cmd` shell sessions **never** inherit vault secrets or master keys, and path-jail rules block access to `~/.nango/.master.key` and `~/.nango/credentials.enc`.
6. **Service-Type & Owner-Scoped Isolation**: Each consumer can only resolve credentials matching its allowed `serviceType` (e.g., automated test suites may only reference dedicated `testing` credentials—never production `llm`, `ssh`, `datasource`, or `s3` secrets). In `team` mode, optional `ownerUserId` marks personal credentials (e.g., personal OAuth 2.1 tokens / API keys) so another member's agent can never act under someone else's identity; unset `ownerUserId` designates shared team service credentials.
7. **OS-Backed Encryption at Rest**: Secrets are encrypted with **AES-256-GCM** in `~/.nango/credentials.enc` (`0600`), with the master key managed by OS Keychain (macOS Keychain / Windows DPAPI via Electron `safeStorage`, or `0600` file / systemd `LoadCredential` on headless Linux team servers).

---

## 2. Unified Architecture

```mermaid
flowchart TD
    UI["UI Credentials View (masked keyPreview only)"]
    UI -->|"GET /api/credentials"| GW["RuntimeGateway (LocalAuthManager Gate)"]
    UI -->|"POST /api/credentials/unlock (re-verify password, 300s TTL)"| GW

    subgraph Daemon["Local Node Daemon (Server-Side Only — Never Exposed to LLM / Sandbox)"]
        GW --> Vault["CredentialVault (AES-256-GCM · ~/.nango/credentials.enc)"]
        MK["MasterKeyProvider (OS Keychain / DPAPI)"] --> Vault
        Vault --> Resolver["AuthResolver (Static · OAuth 2.1 PKCE · Client Creds · Token Server · SigV4 · mTLS)"]
        Resolver --> Redactor["SecretRedactor (Logs · Errors · External Tool Output)"]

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

Every credential carries an immutable `serviceType` so consumers can enforce strict scope boundaries at lookup time:

| `serviceType` | Consumers | Typical `authType` | Transport Injection Point | Isolation Rule |
|---|---|---|---|---|
| `llm` | `llm/provider.ts` | `api_key`, `bearer_token`, `none` | AI SDK provider client headers | Never selectable by MCP, tools, or tests |
| `agent` | `A2aExecutor`, `AguiExecutor`, `RestExecutor` | `bearer_token`, `api_key`, `oauth2_pkce`, `oauth2_client_credentials`, `token_server` | Upstream HTTP/SSE headers | Bound per external agent config |
| `mcp` | `McpHubToolProvider` | `api_key`, `bearer_token`, `oauth2_pkce`, `oauth2_client_credentials`, `token_server`, `mtls`, `exec_auth` | `Streamable HTTP` headers or `stdio` child env | Injected only for the owning server |
| `openapi` | `OpenApiToolProvider` | `api_key`, `bearer_token`, `basic_auth`, `oauth2_pkce`, `oauth2_client_credentials`, `token_server` | Mapped via OpenAPI `securitySchemes` (Header / Query / Cookie) | Domain-pinned + SSRF protected |
| `datasource` | `DataSourceProvider` | `basic_auth` (user/pass), `mtls` | Native DB driver connect options (`pg`, `mysql2`, `vertica`) | Never passed into DuckDB/Parquet or Pyodide |
| `ssh` | `SshProvider` | `private_key` (PEM + passphrase), `basic_auth` | `ssh2` client handshake | Strict host-key pinning; never printed in output |
| `sandbox` | Remote container sandbox (optional) | `api_key`, `bearer_token` | Sandbox control API header | Local Pyodide WASM needs no secret; sandbox code never sees vault |
| `storage` | `S3CompatibleArtifactStore` | `aws_sigv4` (`accessKeyId` + `secretAccessKey` + optional `sessionToken`) | AWS SDK v4 request signer | Scoped to bucket/prefix; public share uses static snapshots or presigned URLs |
| `notification` | `OutboxDispatcher` channels | `bearer_token`, `api_key`, `basic_auth` (SMTP) | Slack / Teams / Webhook / SMTP client | Never readable by agents |
| `testing` | Web-Auto suite variables | `basic_auth`, `api_key`, `bearer_token` | Closure-scoped browser login steps only | Earliest sanitization on output; blocked in assertions & LLM Judge |

---

## 4. Storage Format & Master Key Management

### 4.1 Selective Field Encryption
`CredentialVault` splits every credential into:
- **Public metadata** (plaintext JSON, safe for UI display & routing): `id`, `name`, `serviceType`, `authType`, `provider`, `baseUrl`, `defaultModel`, `headerName`, `envName`, `username`, `clientId`, `tokenUrl`, `authorizeUrl`, `scopes`, `region`, `keyPreview`.
- **Encrypted secret payload** (`ciphertext: "v1:<ivHex>:<authTagHex>:<dataB64>"` using AES-256-GCM with fresh 96-bit random IV per write): `key`, `token`, `password`, `privateKey`, `passphrase`, `clientSecret`, `accessToken`, `refreshToken`, `secretAccessKey`, `sessionToken`, `clientCertPem`, `clientKeyPem`.

### 4.2 Master Key Abstraction (`MasterKeyProvider`)
- **Desktop Production (Electron)**: `OsKeychainMasterKeyProvider` wraps a 32-byte random master key using OS-native encryption (`safeStorage` → macOS Keychain / Windows DPAPI).
- **Headless Linux Team Server / Dev / Tests**: `FileMasterKeyProvider` generates and stores `~/.nango/.master.key` with file permissions `0600` using atomic write-and-rename (operators may also mount the key via systemd `LoadCredential` / external KMS on Linux servers).
- **Zero Repo/Workspace Secrets & Logical-Name References**: `~/NangoSpace/` files (`mcp.json`, `agents/*.md`, `datasources.yaml`, `ssh.yaml`) are safe to commit to Git and MUST reference credentials by **stable logical name** (e.g., `credentialRef: "team-openai"`, `prod-pg-ro`) rather than machine-local random `crd_...` IDs, ensuring seamless portability across developer desktops and the shared team server.

---

## 5. Multi-Protocol Authentication (`AuthResolver`)

To avoid duplicating OAuth refresh logic or header formatting across MCP Hub, OpenAPI, and External Agents, all runtime auth flows live in a single **`AuthResolver`** service backed by `CredentialVault`.

### 5.1 Static Authentication Modes
| `authType` | Secret Fields | Resolution Behavior |
|---|---|---|
| `none` | *(none)* | No auth header/env injected |
| `api_key` | `key` | Injects into configured `headerName` (default `Authorization` / `X-API-Key`), query param, or `stdio` `envName` |
| `bearer_token` | `token` | Injects `Authorization: Bearer <token>` |
| `basic_auth` | `password` (+ public `username`) | Injects `Authorization: Basic <base64(user:pass)>` or passes to DB/SSH driver |
| `private_key` | `privateKey`, optional `passphrase` | Passed directly to SSH client in memory |
| `aws_sigv4` | `secretAccessKey`, optional `sessionToken` (+ public `accessKeyId`, `region`) | Passed to S3-compatible SDK signer |

### 5.2 Dynamic Authentication Modes

1. **OAuth 2.1 PKCE (`oauth2_pkce`) — Interactive User Authorization**
   - Supports enterprise priority order: **Pre-registered Client** → **CIMD** → **DCR**.
   - Opens system browser to `authorizeUrl` with mandatory `code_challenge_method=S256`.
   - Callback handling supports both modes:
     - **Local desktop**: ephemeral loopback listener (`http://127.0.0.1:<port>/oauth/callback`).
     - **Shared team Linux server (`deploymentMode: "team"`)**: HTTPS server callback (`https://<team-host>/api/oauth/callback`) with cryptographic `state` bound to the authenticating `userId`, storing the resulting token under `ownerUserId` to prevent cross-user impersonation.
   - Exchanges the code for `accessToken` + `refreshToken` + `expiresAt`, and persists them encrypted into `CredentialVault`.
   - **Pre-expiry Auto-Refresh**: Before every outbound request, `AuthResolver` checks `expiresAt - 60s`. If expiring, it refreshes under a **per-credential single-flight lock** (`Map<credentialId, Promise>`) so concurrent tool calls never trigger duplicate refresh storms.
2. **OAuth 2.1 Client Credentials (`oauth2_client_credentials`)**
   - Exchanges `clientId` + `clientSecret` at `tokenUrl` in the background, caches `accessToken` in memory + encrypted vault until expiry, and auto-refreshes under the same single-flight lock.
3. **Token Server (`token_server`) — Enterprise Legacy API Ticket Exchange**
   - Calls a user-configured internal token endpoint (configurable URL, method, static credential/body template, JSON token path, and TTL).
   - Caches the resulting short-lived token in memory until expiry, allowing seamless integration with legacy corporate APIs without manual token pasting.
4. **Mutual TLS & Custom CA (`mtls`)**
   - Attaches decrypted `clientCertPem` / `clientKeyPem` (and optional custom CA bundle) to Node `undici` / HTTPS agents for intranet MCP, A2A, OpenAPI, and DB endpoints.
5. **Allowlisted Exec Auth (`exec_auth`, Opt-in Enterprise Escape Hatch)**
   - Runs a user-configured local binary with fixed arguments and timeout to obtain a short-lived token (e.g., corporate SSO CLI).
   - **Hard Constraints**: Strictly configured by the human user in Settings/Credentials UI (never writable by agents or workspace files), executed with stripped environment variables, and stdout scrubbed from all logs.

---

## 6. Leakage Prevention Across All 7 Surfaces

| Attack / Leakage Surface | Concrete Defense Mechanism |
|---|---|
| **1. UI & Shared State (`WorkspaceContext`)** | `GET /api/credentials` only returns `PublicCredentialRecord` (`keyPreview`). Co-editing `sanitizeData()` strips `apiKey`, `password`, `token`, `privateKey`, `secret` before sending snapshots to the LLM. |
| **2. Human Viewing in UI** | Requires re-entering the local login password (`POST /api/credentials/unlock` or single-entry reveal). Plaintext lives only in React component memory, auto-locks after `300s` (or on tab blur/route leave), and is never saved to `localStorage`. |
| **3. LLM Context & Tool Arguments** | Tools accept only `credentialRef` IDs—never raw secrets. Agents cannot call `CredentialVault` directly; there is no "read_credential" tool. |
| **4. SQLite (`run_event`) & `BlobStore`** | `SecretRedactor` scrubs active secret values before persisting `tool.result`, `run.failed`, or external SSE payloads. |
| **5. Logs & Error Stacks** | Structured logger redacts sensitive field names (`*.token`, `*.password`, `*.authorization`, `*.apiKey`) and known secret values; probe/connect errors strip credentials from URLs and headers. |
| **6. Sandboxes & Local Shell (`run_cmd`)** | Pyodide WASM / local / Docker sandboxes run with an empty/allowlisted env (never inheriting daemon secrets or master keys). `local-fs` & `SecurityGateway` path-jail blocks reading `~/.nango/`. |
| **7. Automated Testing Suites** | Only Web-Auto may bind `serviceType: "testing"` credentials; earliest sanitization strips secret values before screenshots/DOM/logs reach assertions or the LLM Judge. |

---

## 7. Implementation Status & Roadmap

### Already Implemented (P1.3A / P1.3B)
- `CredentialVault` with AES-256-GCM selective field encryption, `0600` atomic persistence, `keyPreview` masking, and `MasterKeyProvider` interface ([packages/runtime/src/credentials/vault.ts](../../packages/runtime/src/credentials/vault.ts)).
- Password-gated unlock endpoint (`POST /api/credentials/unlock`) with `300s` TTL and `LocalAuthManager` verification ([packages/runtime/src/gateway/server.ts](../../packages/runtime/src/gateway/server.ts)).
- Server-side LLM connectivity probe (`POST /api/credentials/probe`) without logging secrets.

### Follow-Up Work (P1.4 – P4)
1. **P1.4 (Desktop Security Hardening)**:
   - Implement `OsKeychainMasterKeyProvider` in `apps/desktop` (Electron `safeStorage`).
   - Add `LocalAuthManager.verifyPassword()` (avoid minting an unused session token during unlock) and single-credential reveal (`POST /api/credentials/:id/reveal`).
   - Add global `SecretRedactor` utility wired into logger, error envelopes, and external tool outputs; explicitly deny `~/.nango/` in `SecurityGateway` path jail.
2. **P2 (Multi-Protocol `AuthResolver`)**:
   - Expand `CredentialServiceTypeSchema` (`openapi`, `storage`, `notification`, `sandbox`, `testing`) and `CredentialAuthTypeSchema` (`oauth2_pkce`, `oauth2_client_credentials`, `token_server`, `aws_sigv4`, `mtls`, `exec_auth`).
   - Build `packages/runtime/src/credentials/auth-resolver.ts` with OAuth 2.1 PKCE loopback flow, single-flight refresh lock, Client Credentials, and Token Server support shared by MCP Hub, OpenAPI, and A2A.
3. **P3–P4 (Domain Consumers & Enterprise Auth)**:
   - Wire `DataSource`, `SSH`, `S3CompatibleArtifactStore` (`aws_sigv4`), `DeliveryChannel`, and `Web-Auto` (`serviceType: "testing"` isolation) to `AuthResolver` with service-type enforcement tests.
   - Add `mtls` / custom CA and allowlisted `exec_auth` on demand.
