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

## 9. Config Groups Overview

All predefined keys, defaults, value types, options, and descriptions are maintained in a single source of truth: **`src/lib/config/defaults.ts`** (`CONFIG_DEFAULTS`). Do not duplicate individual key tables in docs.

| Group prefix | Responsibility |
|---|---|
| `sandbox.*` | Code-execution backend (`service` / `wasm`), timeouts, output caps, and WASM runtime/packages |
| `datasource.*` | SQL extraction limits/TTL and inline preview caps |
| `ssh.*` | SSH command timeout, stream output cap, and SFTP transfer limit |
| `skill.*` | Skill storage quotas (per-file bytes, file count, total bytes) |
| `kb.*` | Knowledge-base storage budgets (per-page bytes, max pages, max folders) |
| `host.*` | Host-file workspace roots (`host.file.*`) and Desktop local-shell settings (`host.shell.*`) |
| `download.*` | `download_file` transfer budgets, extension allowlist, and SSRF escape hatch |
| `mcp.*` | MCP discovery/execution timeouts, image cropping, protocol negotiation, and test inspector limits |
| `runner.*` | Programmatic sync/async run timeout |
| `agent.*` | Human-in-the-loop tool approval wait timeout |
| `verification.*` | Verification result payload truncation cap |
| `web_search.*` | Web search timeout and SearXNG language |
| `generative_ui.*` | Enabled A2UI component allowlist |
| `chat.*` | Chat image/text attachment size caps |

> Note: `guardrail.*` pipeline node toggles are persisted in the `config` table but hidden from Admin → Config and managed exclusively in `/admin/guardrails` (see `docs/guardrails.md`).

---

## 10. Adding a New Config Key

1. Add an entry to `CONFIG_DEFAULTS` in `src/lib/config/defaults.ts`.
2. Use the appropriate typed getter (e.g., `getConfigNumber`) in your module to read the value.
3. The next boot will automatically seed the new key into the database via `seedDefaults()`. No database migration is needed.

---
