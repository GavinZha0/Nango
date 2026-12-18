# Built-in Runtime — Pools and Invalidation Contract

> Status: v1
> Audience: backend engineers and operators of the Nango Built-in Agent feature
> See also: `docs/architecture.md` §5.2, `docs/cache.md` (full cache
> inventory + §2.7 HMR `globalThis` pinning rule), `docs/key-rotation.md`

---

## 1. Overview

The built-in runtime relies on several independent pools and caches to ensure high performance and correct authorization:

| Concern | Module | Lifetime |
|---|---|---|
| Authorization | src/lib/access/agent-visibility.ts | per request, no cache |
| Decrypted spec | src/lib/builtin-agents/agent-pool.ts | LRU + 10-min TTL, keyed by gentId, shared across users |
| MCP transport | src/lib/mcp/provider-pool.ts | refcounted + idle reaper, keyed by mcpServerId, shared globally |
| CopilotRuntime | src/app/api/copilotkit/builtin/[...path]/route.ts | per request — never cached |

## 2. Pool Contracts

### 2.1 AgentSpec Pool — `src/lib/builtin-agents/`

| Method | Description |
|---|---|
| `get(agentId)` | Fetches the `AgentSpec` from cache or DB. |
| `invalidate(agentId)` | Removes a specific agent from the cache. |
| `invalidateByCredential(credentialId)` | Removes all agents dependent on this credential. |
| `invalidateAll()` | Clears the entire pool. |

**Key properties.**

- LRU bounded (default 500) with absolute TTL (default 10 min). Even
  with no explicit invalidation, no entry survives longer than the TTL.
- `null` results from the loader (missing / disabled / unresolvable
  credential) are **NOT** cached. A transient null re-enters the loader
  on the next call. This is deliberate: re-enabling an agent must take
  effect immediately.
- Concurrent `get(id)` calls during the first miss share one in-flight
  loader Promise (`lru-cache` `fetchMethod`). No thundering herd.
- `invalidateByCredential(credentialId)` does a reverse-index SELECT
  on `builtin_agent.credential_id` and drops only matching entries.
  Cost scales with the number of dependents, not the cache size.

**What is in an `AgentSpec`.** Decrypted `apiKey`, prompt / temperature,
plus a polymorphic `AgentToolRef[]` decoded from the
`builtin_agent_tool` junction table (kinds: `mcp_server`, `mcp_tool`,
`skill`, `builtin_tool`). Today the runtime acts on `mcp_server`,
`skill`, and `builtin_tool`; `mcp_tool` (single-tool granularity from
an MCP server) is loaded but not yet wired.

### 2.2 MCP Provider Pool — `src/lib/mcp/`

| Method | Description |
|---|---|
| `borrow(serverId)` | Gets or creates a connection for the MCP server. |
| `release(serverId, provider)` | Decrements refcount for a connection. |
| `evict(serverId)` | Detaches the connection from the pool. |
| `startReaper()` | Starts background cleanup of idle connections. |
| `shutdown()` | Gracefully closes all connections. |

**Lifecycle states for one entry.**

```
                 borrow (first miss)
nothing ──────────────────────────────► in-flight create
                                          │ resolved
                                          ▼
            ┌───────────────────────  active (refs > 0)  ◄────────────┐
            │                              │                            │
            │                          all releases                    borrow
            │                              │                            │
            │                              ▼                            │
            │                       idle (refs=0,  ───────► reaper ────►│
            │                       idleSince set)   waits idleTimeoutMs│
            │                                                          │
            ▼                                                           │
        evict()                                                         │
            │  refs > 0 ─► detached (entry removed; finishes on old)    │
            │                                                           │
            └─ refs = 0 ─► immediate close + remove ───────────────────►
                                                                  closed
```

**Key properties.**

- One transport per server, period. Refcounting ensures concurrent
  borrows share the same connection.
- When an upstream server advertises MCP tasks support (V1 `capabilities.tasks`,
  V2 `2026-07-28` `extensions["io.modelcontextprotocol/tasks"]`, or tool-level
  `execution.taskSupport`), each pooled `Client` binds one long-lived
  `@modelcontextprotocol/ext-tasks` `TaskEnabledSession` (`preference: "allow"`),
  torn down before `client.close()`. Per-RPC timeouts use `mcp.execution_timeout`
  (default 60s), whole-task settlement uses `mcp.task_timeout` (default 600s),
  and run aborts or task timeouts send best-effort `tasks/cancel`.
- `evict(id)` while a borrow is active **detaches** the entry: the
  current users keep using the old connection; the next `borrow()`
  opens a fresh one. The old connection is closed when its last
  release lands. This prevents "yank the rug under in-flight requests"
  failures during credential / config changes.
- The reaper runs on `reaperIntervalMs` (default 60 s) and closes
  entries that have been idle (`refs=0`) for `idleTimeoutMs` (default
  5 min). The interval is `unref()`'d so the reaper never keeps the
  Node process alive on its own.
- Concurrent first-time borrows for the same server share an in-flight
  creation Promise. Failed creates are **not** cached; the next borrow
  retries.

**Safety assumption.** The pool assumes every MCP server is
**connection-stateless** — tool calls do not depend on per-connection
state on the server side (current working directory, open transactions,
session affinity, …). This holds for the tools we ship: search APIs,
HTTP/REST bridges, read-only DB queries. If you add a stateful MCP
server, do NOT register it through this pool; build a per-call client
instead.

### 2.3 Skill Pool — `src/lib/skills/skill-pool.ts`

| Aspect | Value |
|---|---|
| Cardinality | One `SkillSpec` per `skillId`, shared across users |
| Eviction | LRU with `maxSize = 500` |
| Idle TTL | 10 minutes (in-progress refresh on hit) |
| Cost to build | 1 DB round-trip (parse SKILL.md frontmatter), no upstream IO |
| Mutation triggers | API write / folder import — all funnel through `invalidateForSkillChange(skillId)` (`src/lib/skills/invalidation.ts`), which evicts the skill from this pool **and** invalidates every `agentPool` entry binding it (reverse-lookup via `builtin_agent_tool`) |

A `SkillSpec` is a parsed `SKILL.md` (frontmatter +
body) plus runtime metadata. The pool is read-mostly and DB-bound; the
LRU cap is a memory ceiling rather than a contention strategy.

The pool is on the same lifecycle hooks as `agentPool` and
`mcpProviderPool` — see §4 below for the cross-pool invalidation
contract.

---

## 3. Per-Request Flow

```
GET/POST /api/copilotkit/builtin/[...path]
  │
  ├─ session = getSession()         (401 on miss)
  ├─ classify(url.pathname) → { agentId, action } | null
  │
  ├─ Authorize
  │     run/connect: isAgentVisibleTo(agentId, userId) || 404
  │     /info, /threads/*: agentIds = listVisibleAgentIds(userId)
  │                         (503 when empty)
  │
  ├─ For each agentId in the chosen set:
  │     spec = agentPool.get(agentId)
  │     if spec is null: skip silently  (race: just-disabled / dead credential)
  │     for tool in spec.tools where kind=="mcp_server":
  │         try provider = await mcpProviderPool.borrow(serverId)
  │              ledger.push({ serverId, provider })
  │         catch: log warn, agent runs without that tool
  │     agents[agentId] = new BuiltInAgent({...})
  │
  ├─ if agents map is empty: 503         (rare race: every spec returned null)
  │
  ├─ runtime = new CopilotRuntime({ agents })
  ├─ handleRequest = createCopilotRuntimeHandler({ runtime, basePath })
  │
  ├─ withTrace(...) when run/connect, else plain
  │     dispatch(req)
  │
  └─ finally:
        for each entry in ledger: mcpProviderPool.release(serverId, provider)
        await flushLangfuse()
```

The `finally` block must release every borrow regardless of dispatch
outcome. Double-release is tolerated by the pool (the entry's
`provider === provider` identity check rejects a stale release), but
keeping the ledger one-shot keeps refcount accounting auditable in
logs.

### 3.1 User-scoped tool catalog (workflow + chat shared factory)

`src/lib/builtin-tools/build-user-catalog.ts` exports
`buildUserToolCatalog(ownerId)` — the assembly point for the
server-side tool set both chat dispatch (per agent run, filtered to
the agent's bindings) and workflow execution (no agent context,
flat lookup by `node.tool`) consume. Returning the same
`defineTool`-produced `ToolDefinition` objects on both paths keeps
validation, errors, and side effects identical regardless of how a
tool was invoked.

Current entries:

- All catalog tools from `BUILTIN_TOOLS` (run_code_in_sandbox,
  web_search) — zero binding required.
- `extract_dataset_by_sql` — global by design; the data-source slug
  is a parameter and permission is checked inside `execute`.

Intentionally absent: SSH / Skills / MCP / supervisor tools are
all agent-binding-scoped today, and workflow scoping of those
needs a separate decision. The `ownerId` parameter on the factory
is pre-wired so binding-aware tool builders can join later without
breaking callers.

---

## 4. Invalidation Contract

Every write path that mutates a row referenced by either pool **must**
notify the pool. The cross-cutting helpers in
`src/lib/cache/invalidation.ts` package the right combination.

### 4.1 Helper Reference

- `invalidateForCredentialChange(credentialId)`: Invalidates all associated agents and evicts associated MCP servers.
- `invalidateForMcpServerChange(mcpServerId)`: Evicts the MCP server and invalidates any agents that bind it.

### 4.2 Wiring Map

| Write path | Hook | Notes |
|---|---|---|
| `PATCH /api/admin/credentials/[id]` | `invalidateForCredentialChange(id)` + `invalidateCredentialCache()` | Order doesn't matter — UPDATE doesn't break FKs. |
| `DELETE /api/admin/credentials/[id]` | same | The route's 409 usage-precheck guarantees no rows reference the credential at this point, so the reverse-index queries return empty (correct no-op). |
| `POST /api/builtin-agents` | none | A fresh row cannot be in any cache. |
| `PATCH /api/builtin-agents/[id]` | `agentPool.invalidate(id)` | Tool-binding edits are part of the same row's lifecycle; this invalidate covers them. |
| `DELETE /api/builtin-agents/[id]` | `agentPool.invalidate(id)` | Order doesn't matter — `invalidate` is just a `Map.delete`. |
| `PATCH /api/mcp-servers/[id]` | `invalidateForMcpServerChange(id)` (after the UPDATE) | Any field can affect the cached transport (URL, headers, transport type, credential rebind). |
| `DELETE /api/mcp-servers/[id]` | `invalidateForMcpServerChange(id)` (**before** the DELETE) | `builtin_agent_tool.mcp_server_id` is `ON DELETE SET NULL`. After the delete, the reverse-index query returns zero dependent agents — invalidating before captures them. |

### 4.3 Order-of-Operations Rule

For every mutation that breaks an FK reference (`ON DELETE SET NULL`
or `CASCADE`), invalidate **before** the mutation. For mutations that
preserve references (UPDATE, INSERT), order is irrelevant.

There is one borderline case:
`/api/admin/credentials/[id]` DELETE has a 409 precheck that aborts
when *anything* still references the credential. Because the precheck
already ensures no dependents, the post-delete invalidate is a defensive
no-op — kept as a safety net in case the precheck is ever relaxed.

---

## 5. Operator Guide

### 5.1 Tunables

| Variable | Default | Effect |
|---|---|---|
| `AgentPool` `max` | 500 | Hard cap on cached agent specs. Each entry is a small POJO; 500 is generous for typical deployments. |
| `AgentPool` `ttl` | 10 min | Absolute upper bound on staleness. Can be lowered if you don't trust the invalidation hooks. |
| `McpProviderPool` `idleTimeoutMs` | 5 min | How long an unused MCP transport survives. Lower to reclaim faster, raise for bursty workloads. |
| `McpProviderPool` `reaperIntervalMs` | 60 s | Reaper poll cadence. |

Currently neither pool exposes these via env vars; change them at
construction time in `src/lib/builtin-agents/index.ts` /
`src/lib/mcp/index.ts` if needed.

### 5.2 Diagnosing "Why does my edit not take effect?"

Symptom: an admin edited a credential or MCP server and Built-in agent
behavior is still using the old value.

Checklist:

1. **Did the write path call the right hook?** Grep
   `invalidateFor*` near the route's mutation. Missing hook →
   change waits up to `ttl` (AgentSpec) or `idleTimeoutMs` (MCP) to
   self-heal.
2. **Is the caller inside the same Node process?** The pools are
   process-local. Multi-instance deployments with sticky sessions are
   fine; without sticky sessions, an invalidation on instance A does
   not reach instance B. The TTL bounds staleness regardless.
3. **MCP edit specifically:** check that the `evict` call ran *before*
   any DELETE on the row. Post-delete eviction queries can return
   zero dependents (FK already null'd).
4. **Credential edit specifically:** verify both
   `invalidateForCredentialChange` AND `invalidateCredentialCache` ran
   — they target two different caches (the spec pool vs. the
   credential lookup cache used by adapters).

### 5.3 SIGTERM / Graceful Shutdown

`McpProviderPool.shutdown()` is the SIGTERM handler. It:
- flips `shuttingDown = true`, so future `borrow()` calls reject;
- stops the reaper;
- closes every entry (in-flight borrows are released on the old
  connection then closed).

The route module does not currently wire this to a process signal;
deployments that care should add a `process.on('SIGTERM', ...)` handler
that awaits `mcpProviderPool.shutdown()`. CopilotRuntime objects are
per-request and need no shutdown.

### 5.4 Multi-Instance Considerations

> **v1 boundary:** Nango is a single-instance runtime — multi-replica
> auto-scaling is **not** a supported deployment shape (see AGENTS.md
> "Runtime boundary"). The notes below are forward-looking only; they
> describe what *would* break if someone bypassed the v1 boundary.

The `AgentSpec`, MCP, Skill, credential lookup and `EntityCatalog`
caches all live per process. Under multi-replica scale-out, every
cache entry can independently exist N times and invalidation hooks
reach only the instance that handled the write — TTL eventually
heals staleness, but the window is the per-cache TTL (mostly 10 min).
The pools' refcounting + reaper logic doesn't distribute cleanly over
a network, so the right fix if v1 boundary is ever lifted is a Redis
pub/sub (or PG `LISTEN/NOTIFY`) channel that broadcasts invalidate
calls — not a shared cache.

---

## 6. MCP Tool Namespacing (`src/lib/mcp/tool-namespace.ts`)

**CONTRACT**: Every MCP tool exposed to a Built-in agent is renamed to `<prefix>_<rawToolName>` in `dispatch/builtin.ts` via `namespaceMcpProvider`, while upstream `client.callTool` calls and `McpProviderPool` continue using `rawToolName`.

- **Prefix derivation**: `buildMcpToolPrefix({ group, name, serverId })` joins trimmed non-empty `group` and `name` with `_`, sanitizes to `[A-Za-z0-9_-]`, falls back to `mcp-<serverId[:6]>` when empty, and truncates to 24 chars (`17 + '-' + 6-char sha1 base36`). Collisions within the same agent are disambiguated by `resolveAgentMcpPrefixes` (sorted by `serverId`, appending `-${serverId[:4]}` from the second server onward).
- **Length cap**: `toAgentToolName` enforces `<= 64` chars by truncating `rawToolName` and appending `-${6-char sha1 base36}`.
- **Origin metadata**: `namespaceMcpProvider` attaches `MCP_TOOL_META` (`{ source: "mcp", mcpServerId, rawToolName, annotations }`) so downstream middlewares never confuse MCP tools with built-in tools. Modifying a server's `group` or `name` changes its agent-facing tool names; historical run records retain the old names.

---

