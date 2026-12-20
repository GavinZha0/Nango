# Workspace & Storage Model

## Two-Tier Workspace
- **Default Global Workspace (`~/NangoSpace/`)**: Single source of truth for shared assets (`config/`, `agents/`, `teams/`, `skills/`, `kb/`, `workflows/`, `dashboards/`, `tests/`, `artifacts/`, `exports/`). Loaded into an immutable `WorkspaceSnapshot` and atomically swapped via debounced `fs.watch` (`WorkspaceManager`).
- **Optional Task `workingDir` / `gitWorktree`**: Attached to `session` or `task` only when running local CLI or future ACP coding agents. Shared resources (MCP, Skills, KB, SSH, DataSource) always resolve from `~/NangoSpace/`.

## Runtime Storage (`<AppData>/nango/`)
| Data Category | Engine | Location / Policy |
|---|---|---|
| Kernel state, chat & tool ledger | `node:sqlite` (WAL, `allowExtension: true`) | `nango.db` (7 core tables, ACID transactions) |
| Large tool outputs & binary payloads | `BlobStore` (SHA-256 content-addressed) | `blobs/<YYYY-MM>/<sha256>` (auto-externalized > 8 KB) |
| OLAP datasets & DAG channel (P3) | Embedded DuckDB 2.0 + Parquet | `cache/datasource/` (read-only generations with GC) |
| Future vector search | `sqlite-vec` + `FTS5` (or DuckDB `vss`) | Re-buildable derived index only |
| Secrets | OS Keychain | Never stored in SQLite, logs, or LLM context |
