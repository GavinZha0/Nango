# MCP Hub, OpenAPI Ingestion & Tool Governance

> **Scope**: Internal tool aggregation hub (`packages/domains/mcp-hub`), OpenAPI 3.0/3.1 ingestion, virtual tool groups, multi-protocol authentication (`AuthResolver` + `CredentialVault`), smart tool discovery (`search_tools` / `call_tool`), and the 3-stage security & approval pipeline.  
> **Non-Goal**: Nango's MCP Hub is strictly an **internal aggregation hub** for Nango's own agents—it does **not** expose an external northbound `/mcp` proxy server, and it does **not** support deprecated legacy SSE transport.

---

## 1. Tool Taxonomy & Trust Boundaries

All tools enter `ToolRegistry` (`packages/runtime/src/tools/registry.ts`) through the unified `ToolProvider` interface (`namespace`, `listTools()`, `invoke()`), assemble into an AI SDK `ToolSet`, and pass through the single `SecurityGateway` pipeline.

Across trust boundaries, tools fall into four distinct categories:

| Category | Examples | Namespace & Execution | Governance Rules |
|---|---|---|---|
| **1. Built-in Local & Domain Tools** | `local-fs` (`read_file`, `write_file`, `list_dir`, `run_cmd`), `datasource`, `sandbox`, `ssh`, `skills`, `kb`, `codeflow` | Host / local runtime; unprefixed | Layer 1 hard invariants (Path Jail, SQL AST, SSH policy, Sandbox offline mode); local CLI (`run_cmd`) is strictly separate from MCP `stdio` and gated by `host.shell.enabled` |
| **2. Frontend Co-Editing Tools** | `propose_page_edit`, `discard_page_edit`, `navigate_to` | Executed in UI via WS `client_tool` RPC | Non-destructive draft proposals only; persistence requires human click on Save |
| **3. External MCP Servers** | `stdio` (managed subprocess) & `streamable-http` (MCP 2026-07-28) | Deterministic `<serverId>_<rawTool>` namespace (`namespaceMcpTool`: prefix <= 24 chars, total <= 64 chars with a short SHA-1-derived suffix on overflow) | Managed process tree & env isolation; outputs treated as untrusted external data |
| **4. OpenAPI 3.0/3.1 APIs** | Legacy/enterprise REST APIs via OpenAPI JSON/YAML or URL | Deterministic `<serverId>_<operationId>` namespace (<= 64 chars; `<method>_<path_slug>` when `operationId` is missing) | Parsed directly into `ToolDefinition` inside MCP Hub (no dummy MCP subprocess); SSRF protection + method-based risk tiers |

---

## 2. MCP Hub Internal Architecture

```mermaid
flowchart TD
    Agent["Built-in Agent (agent-loop.ts)"] --> Sec["SecurityGateway (Layer 1 Invariants + Risk + auto/never Approval)"]
    Sec --> Reg["ToolRegistry (packages/runtime)"]
    Reg --> Router["Group Router & Discovery (Direct Mode OR Smart: search_tools + call_tool)"]
    Router --> Index["Local Tool Index (in-memory SQLite FTS5; sqlite-vec planned)"]
    Router --> Hub["MCP Hub (packages/domains/mcp-hub)"]

    Hub --> Auth["AuthResolver (Static / OAuth refresh / Client Creds / Token Server)"]
    Auth --> Vault["CredentialVault (AES-256-GCM + OS Keychain)"]

    Hub --> Stdio["MCP stdio Pool (process tree + env isolation)"]
    Hub --> Http["MCP Streamable HTTP (Tasks / Skills over MCP)"]
    Hub --> OpenAPI["OpenAPI 3.0/3.1 Provider (schema → ToolDefinition + SSRF guard)"]
```

### Supported Upstream Types (No Legacy SSE)
1. **`stdio` MCP**: Local subprocesses (`node`, `npx`, `uvx`, local binaries) via `McpConnectionPool` (`connection-pool.ts`, keyed per server and `userId`) with config-signature reconnect and a safe child env (`buildSafeChildEnv()`) plus only the server's resolved credential env var.
2. **`streamable-http` MCP**: Modern MCP 2026-07-28 remote transport supporting:
   - **Connection Keep-Alive & Reconnect**: Global `mcp.keep_alive_interval_sec` setting in `config/settings.yaml` (default `0` = off, up to `600s`) so long-lived sessions survive idle timeouts behind corporate reverse proxies/Nginx.
   - **MCP Tasks** (`io.modelcontextprotocol/tasks`, `tasks-ext.ts`): task-aware `callTool()` plus `tasks/get`, `tasks/update`, `tasks/cancel`, tracked in memory per user/server (`McpTaskTracker`, up to 3 milestone snapshots). Currently used by `McpInspector` / Verification only; agent-loop calls are synchronous. Planned: Sleep-Now / Fetch-Later integration with [long-running-tasks.md](../02-kernel/long-running-tasks.md).
   - Planned: **MCP Apps** (`io.modelcontextprotocol/ui`, `ui://` resources): enabled per server by the `interactiveUi` ("Interactive UI") option in `mcp.json` (default `true`; when `false` the extension is not advertised and the server falls back to text). There is no per-agent switch because connections are pooled per server. UI renders in Canvas through the separate-origin sandbox proxy with declared CSP; view-originated `tools/call` is limited to the same server and `app`-visible tools and goes through `ToolInvoker` policy/approval. Details: [canvas-artifacts-sharing.md](../04-features/canvas-artifacts-sharing.md).
   - **Skills over MCP** (`io.modelcontextprotocol/skills`, `skills-ext.ts`): list skills, read and digest-verify files (`SKILL.md` first), and install into local `~/Nango/space/skills/`.
3. **`openapi` API Server** (`openapi-provider.ts`): Direct ingestion of OpenAPI 3.0/3.1 JSON specs (`specUrl` or `specPath`; YAML is not parsed yet) into `ToolDefinition`—no redundant proxy process. Path, query, and header parameters are mapped; base URL comes from `baseUrl` / `url` / `servers[0]` / spec origin. HTTP methods map automatically to default risk tiers:
   - `GET` / `HEAD` / `OPTIONS` → `low`
   - `POST` / `PUT` / `PATCH` → `high`
   - `DELETE` → `critical` (requires approval)
   - **Response Trimming**: Optional `maxResponseChars` trimming before results enter LLM context.

### Universal Tool Filter & Unified `McpInspector`
- **Single Unified Path**: Built-in Agents (`ToolRegistry`), `McpInspector` UI (`/api/mcp/*`), and MCP Verification automated tests all route through the single `McpHubToolProvider` instance (shared `AuthResolver`, `userId`-isolated connection pooling, `toolFilter`, `ext/tasks`, `resources`, and `prompts`).
- **Universal `toolFilter` (`mcp.json`)**: Applies uniformly across `stdio`, `streamable-http`, and `openapi` servers to control which upstream tools are imported (supports name globs like `get_*`, OpenAPI paths like `/v1/orders`, HTTP methods like `GET`/`HEAD`, `read-only`, and `!` exclusions; positive rules OR within the same dimension and AND across dimensions). Per-agent tool scoping is handled separately on Agent definitions (`allowedTools` / `deniedTools` / `toolGroups`) so `McpInspector` always shows all imported tools for testing.
- **Capability-Driven `McpInspector`** (`/api/mcp/*` routes): Displays live connection status (with non-blocking startup warm-up) and dynamic tabs for `Tools` (with `mcp_tool_history` SQLite replay/pin + async `ext/tasks` handle support), `Resources` (`resources/read`), `Prompts` (`prompts/get`), `Tasks` (`tasks/get`, `tasks/update` for `input_required`, `tasks/cancel`), and `Skills` (`ext/skills` listing, SHA-256/size/frontmatter integrity verification, and one-click install to workspace), plus a `Servers | Groups` toggle for managing Virtual Tool Groups.

---

## 3. Virtual Tool Groups

Inspired by `samanhappy/mcphub`, MCP Hub supports **Virtual Tool Groups** (`ToolGroupConfigSchema`: `description`, `members[{ serverId, tools? }]`; omitting `tools` includes the whole server) in `~/Nango/space/config/mcp.json` so an agent can bind a curated slice of tools across multiple MCP and OpenAPI servers without pulling in dozens of irrelevant tools:

```json
{
  "servers": {
    "github": { "transport": "streamable-http", "url": "https://...", "credentialRef": "team-github" },
    "jira_api": { "transport": "openapi", "specUrl": "https://.../openapi.json", "credentialRef": "team-jira" }
  },
  "groups": {
    "release-ops": {
      "description": "Curated release management tools",
      "members": [
        { "serverId": "github", "tools": ["list_prs", "get_pr", "create_release"] },
        { "serverId": "jira_api", "tools": ["get_issue", "add_comment"] }
      ]
    }
  }
}
```

- Agents declare `toolGroups: ["release-ops"]` and/or `mcpServers: ["github"]` in their `agents/*.md` frontmatter.
- `McpHubToolProvider.listTools(caps)` filters exposed tools to the union of servers/groups granted to that agent. If an agent declares neither `mcpServers` nor `toolGroups`, all enabled servers' tools are exposed.

---

## 4. Multi-Protocol Authentication (`AuthResolver` + `CredentialVault`)

Authentication is cleanly split into two layers shared by **MCP Hub**, **OpenAPI**, and **A2A**:

1. **`CredentialVault` (Encrypted Storage Only)**
   - Stores secrets encrypted at rest (AES-256-GCM; master key in OS Keychain / DPAPI) in `~/Nango/data/credentials.enc`.
   - Zero plaintext in SQLite, `~/Nango/space/`, logs, or LLM context.
   - Persists both static secrets and dynamic OAuth fields (`accessToken`, `refreshToken`, `expiresAt`, `scopes`). Auth types: `none`, `api_key`, `bearer_token`, `basic_auth`, `private_key`, `oauth_client`, `oauth2_pkce`, `token_server`, `mtls` (`mtls` is declared but not resolved yet).
2. **`AuthResolver` (Runtime Resolution & Refresh, `packages/runtime/src/credentials/auth-resolver.ts`)**
   - **Static**: API Key (custom header, query param, or default `Authorization: Bearer`; plus `stdio` env var, default `MCP_API_KEY`), Bearer Token, Basic Auth; static `headers` can also be set per server in `mcp.json`.
   - **OAuth 2.1 PKCE (refresh only)**: Uses stored `accessToken` / `refreshToken`; automatic pre-expiry refresh guarded by a per-credential **single-flight lock**, with refreshed tokens written back to `CredentialVault`. Planned: interactive authorization (system browser → loopback callback on desktop, or HTTPS `/api/oauth/callback` with `state` bound to `userId` on team servers).
   - **OAuth 2.1 Client Credentials**: Machine-to-machine token exchange + TTL caching (single-flight).
   - **Token Server (Dynamic Ticket Exchange)**: Calls a configured internal token endpoint (supporting enterprise legacy APIs) and caches short-lived tokens by TTL.
   - Planned: **Enterprise Optional**: Pre-registered Client ID → CIMD → DCR; custom CA / mTLS; user-configured allowlisted `Exec Auth Command` (never modifiable by agents).
   - Planned: **OpenAPI `securitySchemes`** mapping. Currently resolved headers/query params are applied uniformly to every OpenAPI request.

---

## 5. Smart Tool Discovery (`search_tools` + `call_tool`)

When an agent is granted many tools (e.g. > 20 across multiple MCP/OpenAPI servers), injecting every JSON Schema into every LLM call wastes prompt tokens and degrades tool-selection accuracy.

### Two Modes (`toolDiscoveryMode: "direct" | "smart"`)
- **`direct` (default)**: Injects all granted tool schemas directly into `streamText`.
- **`smart` (opt-in per agent via `toolDiscoveryMode`; automatic threshold switching is planned)**: Replaces the MCP/OpenAPI tools with two meta-tools:
  1. `search_tools({ query, limit })` — searches the local tool index (default 8, max 20) within the agent's granted tools and returns names, descriptions, and input schemas.
  2. `call_tool({ toolName, args })` — invokes a discovered tool by its exact namespaced name; ungranted targets are rejected with `POLICY_DENIED`.

### Local-First Indexing (Zero External DB)
- **Stage 1 (Zero Embedding Cost)**: `LocalToolIndex` (`tool-index.ts`) indexes tool names, server IDs, server `group` labels, descriptions, and parameter names in an in-memory `node:sqlite` **FTS5 (BM25)** table with per-server incremental updates (`upsertServer` / `removeServer`). Zero external dependencies, zero API cost.
- **Stage 2 (Planned, Optional Hybrid Search)**: Load **`sqlite-vec`** via the already-reserved `allowExtension: true` handle to combine FTS5 + semantic vector search. Index lives under `~/.nango/` as a rebuildable derived cache.

### Hard Security Invariant for `call_tool`
> **SECURITY**: `call_tool` must **never** act as a security bypass wrapper. In `packages/runtime/src/harness/agent-loop.ts` (tool wrapper and `toolApproval` hook), any `call_tool` invocation is **unwrapped** to its target `args.toolName` and `args.args` before calling `SecurityGateway.evaluateToolCall()`, enforcing the exact same capability allow/deny list, path jail, risk tier, and `auto`/`never` approval gate as direct tool calls.

---

## 6. Three-Stage Security Guardrails & Approval Pipeline

All tools—built-in, CLI, MCP, and OpenAPI—pass through one unified pipeline:

```text
[Stage 1: Pre-Execution Gate — agent-loop.ts → SecurityGateway]
  ├─ Layer 1 Hard Invariants (non-bypassable in both 'auto' and 'never' modes):
  │   · Agent capability grant (allowedTools / deniedTools)
  │   · Path Jail (workingDir + allowedDirs + authorizedPaths ro/rw, symlink-safe)
  │   · Policy rules evaluated by strict precedence: deny > require_approval > allow
  │   · Registered guards (`stage: "hard"`: ssh-hard, sandbox-hard, sql-hard; `stage: "policy"`: shell-policy, sql-policy); SSRF host/scheme check runs inside MCP Hub / executors
  ├─ Layer 2 Risk Classification (low | high | critical):
  │   · Built-in static + dynamic parameter escalation (read-only shell → low; rm/drop → critical)
  │   · MCP annotations (destructiveHint → critical; readOnlyHint: false → high; default low)
  │   · OpenAPI HTTP method (GET → low; POST/PUT/PATCH → high; DELETE → critical)
  └─ Layer 3 2-Tier Approval Mode (auto | never):
      · never: skips HITL prompts (autonomous long-running tasks; Layer 1 still enforced)
      · auto (default): low auto-runs; critical, `requiresApproval`, policy require_approval, or write/high calls that are unattended or lack `allowWrites` suspend to a persisted interaction

[Stage 2: Execution & Error Normalization — ToolRegistry → ToolProvider]
  ├─ Secrets injected only at the final transport boundary (never in tool args, run_event, or logs)
  ├─ Thrown errors caught by the agent-loop tool wrapper and returned as `{ isError: true, status: "error", message }`
  └─ `policy.denied` recorded in run_event for Trace audit

[Stage 3: Post-Execution Output Guardrails — External Tool Results]
  ├─ `sanitizeToolOutput` → `sanitizeExternalOutput()` strips control tags (`[filtered]`) from all tool outputs
  ├─ Redacts active vault secrets (`[REDACTED]`) before persisting or streaming
  └─ `KernelStore.appendRunEvent` externalizes `tool.result` results > 8 KB into content-addressed BlobStore
```

> **Kernel Purity**: `packages/kernel/src/security.ts` stays zero-dependency. Heavy domain validators (SQL AST parser, SSH command matcher, shell policy, sandbox) are owned by each `ToolProvider.guards()` implementation and registered automatically via `registerProviderGuards()` (`packages/runtime/src/guardrails/index.ts`) at startup.

---

## 7. MCP Market & Skills over MCP

- **MCP Market**: Curated `MCP_MARKET_CATALOG` presets (`market-catalog.ts`, served by `/api/mcp/market`) for one-click setup of MCP and OpenAPI servers.
- **Skills over MCP**: List remote skills, read and digest-verify files (`SKILL.md` first, then helper files via Resources), and install them into local `~/Nango/space/skills/` (`/api/mcp/servers/:id/skills/install`) so they load through the same skill loader.

---

## 8. Implementation Checklist (P2)

> Status: items 1–5 are implemented, except where marked Planned. Module layout differs from the original plan: `index.ts` (provider, groups, smart mode), `connection-pool.ts`, `openapi-provider.ts`, `tool-index.ts`, `tool-filter.ts`, `tasks-ext.ts`, `skills-ext.ts`, `market-catalog.ts` (outbound SSRF checks use `@nango/kernel`'s `assertSafeOutboundUrl` / `createSafeFetch` in `packages/kernel/src/net-guard.ts`).

1. **Shared Contracts** (`packages/shared/src/workspace.ts`, `credentials.ts`, `extensions.ts`):
   - Add `"openapi"` transport and `ToolGroupConfigSchema`; add `toolGroups` and `toolDiscoveryMode` to `AgentDefinitionSchema` / `CapabilityGrant`.
   - Extend `CredentialAuthTypeSchema` with `oauth2_pkce`, `token_server`, and `mtls`.
   - Add pluggable guard registration on `SecurityGateway` (implemented as `registerGuard`).
2. **AuthResolver** (`packages/runtime/src/credentials/auth-resolver.ts`):
   - Implement static, OAuth 2.1 PKCE (single-flight refresh; loopback authorization planned), Client Credentials, and Token Server resolvers backed by `CredentialVault`.
3. **MCP Hub Modularization** (`packages/domains/mcp-hub/src/`):
   - Split into the modules listed above (MCP Apps and `sqlite-vec` planned).
4. **Loop Unwrapping & Output Sanitizer** (`packages/runtime/src/harness/agent-loop.ts`):
   - Unwrap `call_tool` inside `toolApproval` so `SecurityGateway` evaluates the real underlying tool; add external tool output sanitization.
5. **Verification Tests**:
   - Virtual group filtering (ungranted MCP/OpenAPI tools never leak).
   - OpenAPI method risk mapping (`GET` low vs `DELETE` critical) + SSRF private-IP rejection.
   - `search_tools` + `call_tool` security unwrapping (high-risk target behind `call_tool` still triggers `require_approval` / `deny`).
   - OAuth 2.1 single-flight token refresh and Token Server caching without leaking secrets into `run_event`.
