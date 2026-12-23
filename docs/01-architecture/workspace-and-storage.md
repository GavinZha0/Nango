# Workspace & Storage Model

## Two-Tier Workspace
- **Default Global Workspace (`~/NangoSpace/`)**: Single source of truth for shared assets (`config/`, `agents/`, `teams/`, `skills/`, `kb/`, `workflows/`, `tests/`, `artifacts/`, `exports/`, `memory/`). Loaded into an immutable `WorkspaceSnapshot` and atomically swapped via debounced `fs.watch` (`WorkspaceManager`).
- **Optional Per-User Space (`~/NangoSpace/users/<username>/`)**: Reserved for small-team shared Linux server mode (P4) to isolate per-user personal memory (`USER.md`) and preferences while keeping all team assets (`agents/`, `skills/`, `kb/`, `workflows/`, `tests/`, `config/`) **equal-rights and shared** (zero RBAC or `visibility` columns). Distributed local workbenches share assets with teammates and the team server directly via **Git** (`Pull / Push`), with zero custom publish protocol.
- **Optional Task `workingDir` / `gitWorktree`**: Attached to `session` or `task` only when running local CLI or future ACP coding agents. Shared resources (MCP, Skills, KB, SSH, DataSource) always resolve from `~/NangoSpace/`.

## Runtime Storage (`<AppData>/nango/`)
| Data Category | Engine | Location / Policy |
|---|---|---|
| Kernel state, chat & tool ledger | `node:sqlite` (WAL, `allowExtension: true`) | `nango.db` (7 core tables, ACID transactions; `session.user_id` defaults to `'local'`) |
| Large tool outputs & binary payloads | `BlobStore` (SHA-256 content-addressed) | `blobs/<YYYY-MM>/<sha256>` (auto-externalized > 8 KB) |
| OLAP datasets & DAG channel (P3) | Embedded DuckDB 2.0 + Parquet | `cache/datasource/` (read-only generations with GC) |
| Future vector search | `sqlite-vec` + `FTS5` (or DuckDB `vss`) | Re-buildable derived index only |
| Secrets | OS Keychain | Never stored in SQLite, logs, or LLM context |
