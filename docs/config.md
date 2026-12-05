# Configuration Management

> Audience: backend engineers and administrators
> See also: `src/lib/config/defaults.ts` (single source of truth for all config keys)

---

## 1. Overview

Nango uses a centralized, DB-backed configuration system. All tunable
runtime parameters — timeouts, cache sizes, sandbox settings, file
limits, observability targets — live in the `config` table and are
managed through the Admin → Config page.

**Resolution order:** code default (fallback) → DB value (authoritative).
There is no env-var override layer for runtime parameters. The DB is
the single source of truth.

**What stays in `.env`:** only infrastructure parameters needed before
the database is available — DB connection (`POSTGRES_*`), auth secrets
(`BETTER_AUTH_*`), encryption keys (`CREDENTIAL_ENCRYPTION_*`), and
logging (`NANGO_LOG_LEVEL`).

---

## 2. Schema

The `config` table stores the configuration parameters:

| Column | Type | Description |
|---|---|---|
| `id` | uuid | Primary key |
| `key` | text | Unique dot-notation key (e.g. 'sandbox.timeout') |
| `value` | text | Current value (string representation) |
| `value_type` | text | 'string' \| 'number' \| 'boolean' \| 'json' |
| `options` | jsonb | Enum allowed values (NULL = free input) |
| `prev_value` | text | Previous value for single-level rollback |
| `description` | text | Human-readable description |

**Key design decisions:**

- **Single `key` column with dot-notation** instead of separate
  group + name columns. Avoids hierarchy ambiguity
  (`datasource.extract.ttl_hours` — is the group `datasource` or
  `datasource.extract`?). Grouping is derived from the first segment
  at display time.
- **`value` stored as text**, parsed by typed getters at read time.
  Keeps the schema simple; type safety lives in the application layer.
- **`options` as JSONB array** for enum configs. NULL means free input. The UI
  renders a dropdown when options is non-null.
- **`prev_value`** provides single-level undo. Sufficient for the
  rare "just changed it, want to revert" scenario. Full audit history
  can be added later via a `config_audit` table if needed.
- **`value_type`** drives UI control rendering: text input for
  `string`/`number`, switch for `boolean`, JSON editor for `json`,
  dropdown for entries with `options`.

---

## 3. Boot Sequence

```
instrumentation.ts (Next.js register hook)
  │
  ├─ 1. recordProcessBoot()        — needs DB
  │
  ├─ 2. seedDefaults()             — inserts missing keys (see §4)
  ├─ 3. loadAllConfigs()           — populates in-memory cache
  │
  ├─ 4. bootstrapScheduler()       — may read config
  └─ 5. getActiveAdapter()         — reads sandbox service configuration
```

Steps 2–3 run before any module that reads config values.
`seedDefaults` and `loadAllConfigs` are tolerant of DB failures (log
warning and fall back to code defaults).

---

## 4. Seeding Strategy

Two mechanisms ensure default config rows exist:

### 4.1 Migration (initial install)

Migration 0028 creates the `config` table and inserts all default
rows with `ON CONFLICT DO NOTHING`. This runs once during initial
deployment.

### 4.2 Boot-time seed (future additions)

`seedDefaults()` runs on every boot. It performs a single
`SELECT key FROM config`, computes the set difference against
`CONFIG_DEFAULTS` in code, and inserts only missing keys.

| Scenario | Behavior |
|---|---|
| Fresh install (migration ran) | 1 SELECT, 0 missing, returns immediately |
| Normal restart | Same — 0 missing |
| Code adds config key #37 | 1 SELECT, finds 1 missing, inserts it |
| Admin modified a value | Key exists — never overwritten |

This is why `CONFIG_DEFAULTS` in `defaults.ts` is the single source of
truth for adding new config keys: add the entry there, and the next
boot automatically seeds it into the DB.

---

## 5. Read API

The configuration service provides typed getters (`getConfig`, `getConfigNumber`, `getConfigMs`, `getConfigBoolean`, `getConfigJson`) that all resolve through an internal `resolve(key)` function.
`resolve(key)` checks the in-memory cache first, then falls back to code defaults, and finally to a provided `defaultValue`.

### Unit conventions

| Value type | Stored unit | Getter | Internal unit |
|---|---|---|---|
| Time | seconds | `getConfigMs()` | milliseconds (× 1000) |
| Size | bytes or MB (suffix in key name) | `getConfigNumber()` | same |
| Count | raw number | `getConfigNumber()` | same |
| Duration (hours) | hours | `getConfigNumber()` | same |

Time values are stored in seconds for admin readability. Code that
needs milliseconds (setTimeout, lru-cache TTL) uses `getConfigMs()`
which multiplies by 1000.

Size values keep their natural unit. Keys with `_mb` suffix store
megabytes; keys with `_bytes` suffix store bytes.

---

## 6. Write API

The write API provides functions to `updateConfig`, `createConfig`, and `deleteConfig`. Predefined keys cannot be deleted. All write operations automatically refresh the in-memory cache by calling `loadAllConfigs()` after the DB write.

---

## 7. Admin API

| Method | Endpoint | RBAC | Purpose |
|---|---|---|---|
| `GET` | `/api/admin/config` | admin | List all configs, grouped by key prefix |
| `POST` | `/api/admin/config` | admin | Create a custom config key |
| `GET` | `/api/admin/config/:key` | admin | Read single config |
| `PATCH` | `/api/admin/config/:key` | admin | Update value (stores prev_value) |
| `DELETE` | `/api/admin/config/:key` | admin | Delete custom key only |

**Predefined keys** (those in `CONFIG_DEFAULTS`) cannot be deleted
via the API — only their values can be updated. Custom keys (admin-
created) can be both updated and deleted.

---

## 8. Admin UI

The Config page (`/admin/config`) displays all parameters in a table
with collapsible group sections. Groups are derived from the first
dot-segment of each key.

| Column | Content |
|---|---|
| Key | Dot-notation key name (monospace) |
| Type | `number` / `string` / `boolean` / `enum` |
| Value | Inline editable: text input, switch (boolean), or dropdown (enum) |
| Previous | Last value before current change; `—` if unchanged |
| Description | Human-readable explanation of the parameter |

All groups start collapsed. Enum configs render as `<Select>` dropdown
with options from the `options` JSONB column.

---

## 9. Config Keys Reference

There are predefined keys across groups such as `sandbox`, `cache`, `datasource`, `ssh`, `skill`, `kb`, `host`, `download`, `auth`, `mcp`, and `observability`. 

For the complete, authoritative list of keys, their default values, and descriptions, always refer to `src/lib/config/defaults.ts`.

### sandbox (8)

| Key | Default | Type | Description |
|---|---|---|---|
| `sandbox.mode` | `wasm` (Desktop) / `service` (Docker) | string (`service` \| `wasm`) | Sandbox backend mode (`service` for external `dify-sandbox`, `wasm` for isolated Pyodide WebAssembly worker) |
| `sandbox.timeout` | 60 | number | Execution timeout in seconds (full wall-clock in `wasm` mode) |
| `sandbox.stdout_max_chars` | 20000 | number | Max stdout chars before truncation |
| `sandbox.stderr_max_chars` | 10000 | number | Max stderr chars before truncation |
| `sandbox.wasm.pyodide_version` | `314.0.8` | string | Pyodide version downloaded from jsDelivr for the WASM Python sandbox |
| `sandbox.wasm.max_rss_mb` | 1024 | number | Soft RSS memory limit in MB for the Pyodide WASM worker process (parent-polled kill on overshoot) |
| `sandbox.wasm.auto_download` | `true` (Desktop) / `false` (Docker) | boolean | Automatically download Pyodide core and imported allowlisted wheels on first use |
| `sandbox.wasm.packages` | `numpy,pandas,pyarrow,pytz,polars,matplotlib,scikit-learn,duckdb,scipy,xgboost,statsmodels,pillow,networkx` | string | Comma-separated allowlist of Pyodide packages eligible for on-demand download (use `*` to allow all; leave empty to disallow all) |

### cache (10)

| Key | Default | Type | Description |
|---|---|---|---|
| `cache.agent_pool.ttl` | 600 | number | Agent pool TTL in seconds |
| `cache.agent_pool.max` | 500 | number | Max cached agent specs |
| `cache.skill_pool.ttl` | 600 | number | Skill pool TTL in seconds |
| `cache.skill_pool.max` | 500 | number | Max cached skill specs |
| `cache.mcp_pool.idle_timeout` | 300 | number | MCP idle timeout in seconds |
| `cache.mcp_pool.reaper_interval` | 60 | number | MCP reaper poll interval in seconds |
| `cache.credential.ttl` | 600 | number | Credential lookup TTL in seconds |
| `cache.entity_catalog.ttl` | 600 | number | Entity catalog TTL in seconds |
| `cache.entity_catalog.max` | 100 | number | Max cached entity lists |
| `cache.thread_state.max` | 5000 | number | Max cached thread states |

### datasource (7)

| Key | Default | Type | Description |
|---|---|---|---|
| `datasource.extract.timeout` | 60 | number | Extract timeout in seconds |
| `datasource.extract.max_rows` | 1000000 | number | Max rows per extract |
| `datasource.extract.ttl_hours` | 24 | number | Cache lifetime in hours |
| `datasource.preview.max_rows` | 200 | number | Preview row hard cap |
| `datasource.preview.max_bytes` | 50000 | number | Preview byte hard cap |
| `datasource.preview.default_rows` | 5 | number | Default preview rows |
| `datasource.cache_root` | *(empty)* | string | Parquet cache root path |

### ssh (5)

| Key | Default | Type | Description |
|---|---|---|---|
| `ssh.exec_timeout` | 60 | number | Command timeout in seconds |
| `ssh.connect_timeout` | 10 | number | Connection timeout in seconds |
| `ssh.max_output_bytes` | 1048576 | number | Max output per stream in bytes (1 MiB) |
| `ssh.max_command_chars` | 20000 | number | Max assembled SSH wire command length in characters |
| `ssh.max_sessions_per_server` | 10 | number | Max concurrent SSH sessions per server (matches OpenSSH MaxSessions default) |

### skill (3)

| Key | Default | Type | Description |
|---|---|---|---|
| `skill.max_file_bytes` | 524288 | number | Max single file size in bytes (512 KB) |
| `skill.max_files` | 200 | number | Max files per skill |
| `skill.max_total_bytes` | 10485760 | number | Max total size per skill (10 MB) |

### kb (4)

Knowledge-base storage and read budgets. Description caps, the page-path length
and the folder-depth cap are code constants in `src/lib/kb/limits.ts`, not keys
here. `kb.max_folders` is also the only bound on
how many index lines a mounted collection injects into every bound agent's
prompt — there is no mount byte budget (see `docs/kb.md`).

| Key | Default | Type | Description |
|---|---|---|---|
| `kb.page_max_bytes` | 262144 | number | Max stored bytes for one knowledge page's content (256 KB) |
| `kb.read_max_bytes` | 65536 | number | Max bytes one `read_kb_page` call returns (64 KB) |
| `kb.max_pages` | 50 | number | Max pages per knowledge collection |
| `kb.max_folders` | 20 | number | Max folders per knowledge collection. A folder is a path prefix its pages share, and each one costs an injected index line in every agent that binds the collection |

### host (10)

Everything that reaches the machine Nango runs on — host-file tools (`host.file.*`) and Desktop-only local shell execution (`host.shell.*`, see `docs/desktop-architecture.md` §4.8).

| Key | Default | Type | Description |
|---|---|---|---|
| `host.file.root` | `/nango_space` (Docker) / `<Documents>/nango_space` (Desktop) | string | Primary host/container directory that host-file tools (`read_file` / `write_file` / `edit_file` / `move_file` / `delete_file` / `create_folder` / `download_file`) use as default workspace; empty or unmounted disables the primary root |
| `host.file.extra_roots` | `[]` | string (JSON) | Additional authorized workspace directories as a JSON array of `{path, access: 'ro' \| 'rw', label?}`; agents reach them via absolute paths and `'ro'` blocks writes/deletes |
| `host.file.read_max_bytes` | 1048576 | number | Max bytes `read_file` returns per call (a `raw` read, which pages by byte from it, included); `edit_file` is capped by it too. Floors at 1 byte |
| `host.file.write_max_bytes` | 1048576 | number | Max bytes `write_file` accepts as one call payload — a whole body or an appended chunk; `edit_file` checks its result against it. Floors at 1 byte |
| `host.shell.enabled` | `true` (Desktop) / `false` (Docker) | boolean | Enable `run_local_command` on the local host (Desktop only; Docker always refuses it) |
| `host.shell.timeout` | 60 | number | Default wall-clock timeout in seconds for `run_local_command` (1–600) |
| `host.shell.max_output_chars` | 30000 | number | Max combined stdout/stderr characters returned before mid-truncation |
| `host.shell.default_shell` | `auto` | string (`auto` \| `powershell` \| `cmd` \| `bash` \| `zsh` \| `sh`) | Default shell interpreter for `run_local_command` |
| `host.shell.allow_any_cwd` | `true` (Desktop) / `false` (Docker) | boolean | Allow `run_local_command` to target directories outside `host.file.root` (Nango app root and `<userData>` secrets dir remain blocked) |
| `host.shell.env_passthrough` | *(empty)* | string | Comma-separated non-sensitive host env var names to forward to `run_local_command` (secret/key/token/password names always refused) |

### download (5)

Budgets for the `download_file` tool. The destination jail is `host.file.root` (above); these keys govern only the transfer. See `docs/host-files.md` §8.

| Key | Default | Type | Description |
|---|---|---|---|
| `download.max_bytes` | 209715200 | number | Max response body in bytes (200 MiB) |
| `download.timeout` | 600 | number | Deadline in seconds for the whole transfer, redirects included |
| `download.max_redirects` | 5 | number | Redirect hops to follow before refusing |
| `download.allowed_extensions` | dsc,txt,md,… | string | Comma-separated file suffixes the destination name may end in |
| `download.allow_private_network` | false | boolean | Escape hatch: permit private/loopback targets, disabling the SSRF guard |

### auth (2)

| Key | Default | Type | Description |
|---|---|---|---|
| `auth.session_expiry` | 604800 | number | Session lifetime in seconds (7 days) |
| `auth.session_refresh` | 86400 | number | Session refresh interval in seconds (1 day) |

### mcp (6)

| Key | Default | Type | Description |
|---|---|---|---|
| `mcp.discovery_timeout` | 10 | number | Tool discovery timeout in seconds |
| `mcp.stdio_discovery_timeout` | 120 | number | `stdio` MCP tool discovery timeout in seconds (allows first-run `npx`/`uvx` downloads) |
| `mcp.execution_timeout` | 60 | number | MCP tool execution timeout in seconds |
| `mcp.crop_image_for_llm` | `true` | boolean | Crop massive base64 image data in tool results before passing to LLM |
| `mcp.version_negotiation` | `auto` | string (`auto` \| `legacy`) | MCP protocol version negotiation mode |
| `mcp.task_poll_history_limit` | 5 | number | Max recent polling snapshots retained per MCP task in the test inspector |

### observability (1)

| Key | Default | Type | Description |
|---|---|---|---|
| `observability.langfuse.targets` | builtin,frontend,proxy_errors | string | Comma-separated Langfuse trace targets |

### guardrail (3)

Runtime toggles for the configurable Guardrails pipeline nodes (see `docs/guardrails.md`). Also manageable directly from `/admin/guardrails`.

| Key | Default | Type | Description |
|---|---|---|---|
| `guardrail.input_injection.enabled` | `true` | boolean | Enable incoming user prompt injection & safety policy scanning (Node 3) |
| `guardrail.result_sanitization.enabled` | `true` | boolean | Enable tool result sanitization middleware (neutralize framework tags in external tool outputs, Node 9) |
| `guardrail.output_redaction.enabled` | `true` | boolean | Enable output redaction & PII/secret masking on streamed and persisted responses (Node 10) |

---

## 10. Adding a New Config Key

1. Add an entry to `CONFIG_DEFAULTS` in `src/lib/config/defaults.ts`.
2. Use the appropriate typed getter (e.g., `getConfigNumber`) in your module to read the value.
3. The next boot will automatically seed the new key into the database via `seedDefaults()`. No database migration is needed.

---
