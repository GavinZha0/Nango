# MCP Hub, OpenAPI Ingestion & Tool Governance

> **Scope**: Internal tool aggregation hub (`packages/domains/mcp-hub`), OpenAPI 3.0/3.1 ingestion, virtual tool groups, multi-protocol authentication (`AuthResolver` + `CredentialVault`), smart tool discovery (`search_tools` / `call_tool`), and the 3-stage security & approval pipeline.  
> **Non-Goal**: Nango's MCP Hub is strictly an **internal aggregation hub** for Nango's own agents—it does **not** expose an external northbound `/mcp` proxy server, and it does **not** support deprecated legacy SSE transport.

---

## 1. Tool Taxonomy & Trust Boundaries

All tools enter `ToolRegistry` (`packages/runtime/src/tools/registry.ts`) through the unified `ToolProvider` interface (`namespace`, `listTools()`, `invoke()`), assemble into an AI SDK `ToolSet`, and pass through the single `SecurityGateway` pipeline.

Across trust boundaries, tools fall into four distinct categories:

| Category | Examples | Namespace & Execution | Governance Rules |
|---|---|---|---|
| **1. Built-in Local & Domain Tools** | `local-fs` (`read_file`, `write_file`, `list_dir`, `run_cmd`), `datasource`, `sandbox`, `ssh`, `skills`, `kb`, `workflow` | Host / local runtime; unprefixed | Layer 1 hard invariants (Path Jail, SQL AST, SSH policy, Sandbox offline mode); local CLI (`run_cmd`) is strictly separate from MCP `stdio` and gated by `host.shell.enabled` |
| **2. Frontend Co-Editing Tools** | `propose_page_edit`, `discard_page_edit`, `navigate_to` | Executed in UI via WS `client_tool` RPC | Non-destructive draft proposals only; persistence requires human click on Save |
| **3. External MCP Servers** | `stdio` (managed subprocess) & `streamable-http` (MCP 2026-07-28) | Forced `<prefix>_<rawTool>` namespace | Managed process tree & env isolation; outputs treated as untrusted external data |
| **4. OpenAPI 3.0/3.1 APIs** | Legacy/enterprise REST APIs via OpenAPI JSON/YAML or URL | Forced `<prefix>_<operationId>` namespace | Parsed directly into `ToolDefinition` inside MCP Hub (no dummy MCP subprocess); SSRF protection + method-based risk tiers |

---

## 2. MCP Hub Internal Architecture

```mermaid
flowchart TD
    Agent["Built-in Agent (agent-loop.ts)"] --> Sec["SecurityGateway (Layer 1 Invariants + Risk + auto/never Approval)"]
    Sec --> Reg["ToolRegistry (packages/runtime)"]
    Reg --> Router["Group Router & Discovery (Direct Mode OR Smart: search_tools + call_tool)"]
    Router --> Index["Local Tool Index (SQLite FTS5 → optional sqlite-vec)"]
    Router --> Hub["MCP Hub (packages/domains/mcp-hub)"]

    Hub --> Auth["AuthResolver (Static / OAuth 2.1 PKCE / Client Creds / Token Server / mTLS)"]
    Auth --> Vault["CredentialVault (AES-256-GCM + OS Keychain)"]

    Hub --> Stdio["MCP stdio Pool (process tree + env isolation)"]
    Hub --> Http["MCP Streamable HTTP (Tasks / Apps / Skills over MCP)"]
    Hub --> OpenAPI["OpenAPI 3.0/3.1 Provider (schema → ToolDefinition + SSRF guard)"]
```

### Supported Upstream Types (No Legacy SSE)
1. **`stdio` MCP**: Local subprocesses (`node`, `npx`, `uvx`, local binaries) with connection pooling, automatic config-signature reconnect, clean process-tree teardown, and minimal env allowlist injection (only the server's own credential env var is injected). **Team Mode Lock (`deploymentMode: "team"`)**: Dynamic UI registration/modification of `stdio` MCP servers is disabled on shared Linux servers—users may add `streamable-http` or `openapi` servers only; `stdio` servers must be pre-installed/allowlisted by the host operator.
2. **`streamable-http` MCP**: Modern MCP 2026-07-28 remote transport supporting:
   - **Connection Keep-Alive & Reconnect**: Optional `keepAliveIntervalSec` heartbeat and exponential-backoff reconnect so long-lived sessions survive idle timeouts behind corporate reverse proxies/Nginx.
   - **MCP Tasks** (`io.modelcontextprotocol/tasks`): Call-Now / Sleep-Now / Fetch-Later async handles integrated with [long-running-tasks.md](../02-kernel/long-running-tasks.md).
   - **MCP Apps** (`ui://`): sandboxed iframe UI rendering with declared CSP and `postMessage` JSON-RPC calls routed back through `SecurityGateway`.
   - **Skills over MCP** (`io.modelcontextprotocol/skills`): `skills/list` + `skills/get` + SHA-256 verification + on-demand Resources fetch, unified with local `~/Nango/space/skills/`.
3. **`openapi` API Server**: Direct ingestion of OpenAPI 3.0/3.1 specs (URL or local file) into `ToolDefinition`—no redundant proxy process. HTTP methods map automatically to default risk tiers:
   - `GET` / `HEAD` / `OPTIONS` → `low`
   - `POST` / `PUT` / `PATCH` → `high`
   - `DELETE` → `critical`
   - **Ingestion Controls**: Supports `includePaths`, `readOnlyOnly: true` (import `GET`/`HEAD` endpoints only), and `maxResponseChars` trimming before results enter LLM context.

### Per-Tool Filtering, Overrides & Health Playground
- **Per-Tool Controls (`mcp.json`)**: Each server entry supports optional `disabledTools: string[]` and `toolOverrides: Record<string, { description?: string }>` so operators can hide noisy endpoints or clarify poor upstream descriptions without forking the server.
- **Health & Try-It → Test Promotion**: The MCP Hub UI displays live connection status (`connected` / `error` / tool count) and lets engineers test-invoke any tool with form inputs, with a one-click **"Save as Test Case"** action exporting into `~/Nango/space/tests/` (MCP Verification).

---

## 3. Virtual Tool Groups

Inspired by `samanhappy/mcphub`, MCP Hub supports **Virtual Tool Groups** in `~/Nango/space/config/mcp.json` so an agent can bind a curated slice of tools across multiple MCP and OpenAPI servers without pulling in dozens of irrelevant tools:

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
- `McpHubToolProvider.listTools(caps)` strictly filters exposed tools to the union of servers/groups granted to that agent (never leaking tools from unrelated enabled servers).

---

## 4. Multi-Protocol Authentication (`AuthResolver` + `CredentialVault`)

Authentication is cleanly split into two layers shared by **MCP Hub**, **OpenAPI**, and **A2A**:

1. **`CredentialVault` (Encrypted Storage Only)**
   - Stores secrets encrypted at rest (AES-256-GCM; master key in OS Keychain / DPAPI).
   - Zero plaintext in SQLite, `~/Nango/space/`, logs, or LLM context.
   - Persists both static secrets and dynamic OAuth/mTLS fields (`accessToken`, `refreshToken`, `expiresAt`, `scopes`, `clientCertPem`, `clientKeyPem`).
2. **`AuthResolver` (Runtime Resolution & Refresh)**
   - **Static**: API Key (Header, Query param, or `stdio` env var), Bearer Token, Basic Auth, Custom Headers.
   - **OAuth 2.1 PKCE**: Opens system browser → local loopback callback (`http://127.0.0.1:<port>/oauth/callback`, mandatory S256 PKCE) on desktop, OR HTTPS callback (`https://<team-host>/api/oauth/callback` with `state` bound to `userId` and stored with `ownerUserId`) on shared team servers → stores tokens in `CredentialVault` → automatic pre-expiry refresh guarded by a per-credential **single-flight lock**.
   - **OAuth 2.1 Client Credentials**: Machine-to-machine token exchange + TTL caching.
   - **Token Server (Dynamic Ticket Exchange)**: Calls a configured internal token endpoint (supporting enterprise legacy APIs) and caches short-lived tokens by TTL.
   - **Enterprise Optional**: Pre-registered Client ID → CIMD → DCR; custom CA / mTLS; user-configured allowlisted `Exec Auth Command` (never modifiable by agents).
   - **OpenAPI `securitySchemes`**: Automatically maps resolved credentials to the exact Header, Query, or Cookie location declared in the spec.

---

## 5. Smart Tool Discovery (`search_tools` + `call_tool`)

When an agent is granted many tools (e.g. > 20 across multiple MCP/OpenAPI servers), injecting every JSON Schema into every LLM call wastes prompt tokens and degrades tool-selection accuracy.

### Two Modes (`toolDiscoveryMode: "direct" | "smart"`)
- **`direct` (default for small toolsets)**: Injects all granted tool schemas directly into `streamText`.
- **`smart` (opt-in or auto above threshold)**: Exposes only two meta-tools to the LLM:
  1. `search_tools({ query, limit })` — searches the local tool index and returns top-K matching tool names, descriptions, and input schemas.
  2. `call_tool({ toolName, args })` — invokes a discovered tool by its exact namespaced name.

### Local-First Indexing (Zero External DB)
- **Stage 1 (Zero Embedding Cost)**: Index tool names, descriptions, tags, and parameter names using `node:sqlite` built-in **FTS5 (BM25)**. Sub-millisecond latency, zero external dependencies, zero API cost.
- **Stage 2 (Optional Hybrid Search)**: Load **`sqlite-vec`** via the already-reserved `allowExtension: true` handle to combine FTS5 + semantic vector search. Index lives under `~/.nango/` as a rebuildable derived cache.

### Hard Security Invariant for `call_tool`
> **SECURITY**: `call_tool` must **never** act as a security bypass wrapper. In `agent-loop.ts`'s `toolApproval` hook, any `call_tool` invocation is **unwrapped** to its target `args.toolName` and `args.args` before calling `SecurityGateway.evaluateToolCall()`, enforcing the exact same capability allow/deny list, path jail, risk tier, and `auto`/`never` approval gate as direct tool calls.

---

## 6. Three-Stage Security Guardrails & Approval Pipeline

All tools—built-in, CLI, MCP, and OpenAPI—pass through one unified pipeline:

```text
[Stage 1: Pre-Execution Gate — agent-loop.ts → SecurityGateway]
  ├─ Layer 1 Hard Invariants (non-bypassable in both 'auto' and 'never' modes):
  │   · Agent capability grant (allowedTools / deniedTools / allowedGroups)
  │   · Path Jail (workingDir + allowedDirs + authorizedPaths ro/rw, symlink-safe)
  │   · Policy rules evaluated by strict precedence: deny > require_approval > allow
  │   · Domain PreCheck hooks (SQL AST read-only, SSH regex, Shell guard, SSRF IP/redirect check)
  ├─ Layer 2 Risk Classification (low | high | critical):
  │   · Built-in static + dynamic parameter escalation (read-only shell → low; rm/drop → critical)
  │   · MCP annotations (destructiveHint → critical; readOnlyHint: false → high; default low)
  │   · OpenAPI HTTP method (GET → low; POST/PUT/PATCH → high; DELETE → critical)
  └─ Layer 3 2-Tier Approval Mode (auto | never):
      · never: skips HITL prompts (autonomous long-running tasks; Layer 1 still enforced)
      · auto (default): low auto-runs; high/critical (or ungranted/unattended writes) suspend to persisted interaction

[Stage 2: Execution & Error Normalization — ToolRegistry → ToolProvider]
  ├─ Secrets injected only at the final transport boundary (never in tool args, run_event, or logs)
  ├─ Thrown errors normalized into structured { isError: true, toolName, message }
  └─ durationMs and policy.denied recorded in run_event for Trace audit

[Stage 3: Post-Execution Output Guardrails — External Tool Results]
  ├─ Sanitize framework/prompt-injection control tags from external MCP / OpenAPI outputs
  ├─ Redact sensitive patterns before persisting or streaming
  └─ Auto-externalize payloads > 8 KB into content-addressed BlobStore
```

> **Kernel Purity**: `packages/kernel/src/security.ts` stays zero-dependency. Heavy domain validators (SQL AST parser, SSRF resolver, SSH command matcher) register as pluggable **PreCheck hooks** from `packages/runtime` / `packages/domains/*` at startup.

---

## 7. MCP Market & Skills over MCP

- **MCP Market**: Reuse V1's lightweight curated `market-catalog.json` inside `packages/domains/mcp-hub` for one-click search and setup of popular `stdio` / `streamable-http` MCP servers.
- **Skills over MCP**: Fetch remote skills (`skills/list`, `skills/get`, SHA-256 digest check, Resources fetch for `SKILL.md` and helper scripts) and present them through the same skill loader as local `~/Nango/space/skills/`.

---

## 8. Implementation Checklist (P2)

1. **Shared Contracts** (`packages/shared/src/workspace.ts`, `credentials.ts`, `extensions.ts`):
   - Add `"openapi"` transport and `ToolGroupConfigSchema`; add `toolGroups` and `toolDiscoveryMode` to `AgentDefinitionSchema` / `CapabilityGrant`.
   - Extend `CredentialAuthTypeSchema` with `oauth2_pkce`, `token_server`, and `mtls`.
   - Add optional pluggable `PreCheckHook` registration on `SecurityGateway`.
2. **AuthResolver** (`packages/runtime/src/credentials/auth-resolver.ts`):
   - Implement static, OAuth 2.1 PKCE (loopback + single-flight refresh), Client Credentials, and Token Server resolvers backed by `CredentialVault`.
3. **MCP Hub Modularization** (`packages/domains/mcp-hub/src/`):
   - Split into `mcp-client.ts` (pool + `stdio`/`streamable-http` + Tasks/Apps/Skills), `openapi-provider.ts` (OpenAPI 3.0/3.1 parser + SSRF guard), `group-router.ts` (virtual groups + agent grant filtering), `tool-index.ts` (SQLite FTS5 → optional `sqlite-vec` for `search_tools` / `call_tool`), and `market-catalog.json`.
4. **Loop Unwrapping & Output Sanitizer** (`packages/runtime/src/agent-loop.ts`):
   - Unwrap `call_tool` inside `toolApproval` so `SecurityGateway` evaluates the real underlying tool; add external tool output sanitization.
5. **Verification Tests**:
   - Virtual group filtering (ungranted MCP/OpenAPI tools never leak).
   - OpenAPI method risk mapping (`GET` low vs `DELETE` critical) + SSRF private-IP rejection.
   - `search_tools` + `call_tool` security unwrapping (high-risk target behind `call_tool` still triggers `require_approval` / `deny`).
   - OAuth 2.1 single-flight token refresh and Token Server caching without leaking secrets into `run_event`.
