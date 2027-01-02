# Workspace & Storage Model

## Unified Root Layout (`~/Nango/` · `--home-dir`)
All files converge under one parent directory (`~/Nango/` by default, or e.g. `/srv/nango/` on a team Linux server via `--home-dir`) split into two sibling directories with a hard Layer-1 security boundary:
- **`~/Nango/space/`** (`--space-dir`): Human-readable workspace assets (safe to open in an IDE, copy, or optionally sync).
- **`~/Nango/data/`** (`--data-dir`): Runtime database (`nango.db`), blobs, caches, `auth.json`, and the single-daemon lock (`daemon.lock`, `daemon.json`), and encrypted secrets (`credentials.enc`, `.master.key`) — **pinned into Layer 1 `blockedPaths`** by `NangoKernel` so agents can never read or write it.

## Three-Tier Context & Isolation Model
1. **Shared Workspace (`~/Nango/space/`) — Source-Agnostic Local Files**:
   - Single source of truth for shared assets (`config/`, `agents/`, `teams/`, `skills/`, `kb/`, `codeflows/`, `tests/`, `artifacts/`, `exports/`, `memory/`, `users/`). Loaded into an immutable `WorkspaceSnapshot` and atomically swapped via debounced `fs.watch` (`WorkspaceManager`).
   - **No Git Assumption**: Nango manages local files directly regardless of whether `~/Nango/space/` is a Git repo. Assets (such as Skills) may be installed via `npx`, downloaded from a URL, cloned via `git`, copied from a local directory, or authored directly. Optional lightweight source provenance metadata (e.g., `{ type: "local" | "github" | "npx" | "url" | "mcp", origin, ... }`, recorded by Skill/KB importers) allows source-aware update checks; Git is simply one optional sync mechanism for teams.
2. **Per-User Scope (`userId`)**:
   - `session.user_id` isolates sessions, task boards, and WS events; `~/Nango/space/users/<userId>/USER.md` isolates personal memory/preferences; `CredentialVault` supports `ownerUserId` personal credentials; OLAP uses `slots/<userId>/`. All shared assets remain **equal-rights** (zero RBAC or `visibility` columns).
3. **Per-Task Scope (`taskId`)**:
   - Each task (and spawned subtask via an isolated `internal` session) owns its execution state, `run_event` ledger, persisted HITL `interaction`s, and optional task-level `workingDir` (`gitWorktree` planned) when bridging local CLI or ACP coding agents. Shared resources always resolve from `~/Nango/space/`.

## Runtime Storage (`~/Nango/data/`)
| Data Category | Engine | Location / Policy |
|---|---|---|
| Kernel state, chat & tool ledger | `node:sqlite` (WAL, `allowExtension: true`) | `nango.db` (7 core tables + `mcp_tool_history`, `schedule_state`, `artifact`, `artifact_version`, `artifact_share`, FTS5 `session_message_fts`; `PRAGMA user_version` migrations; `session.user_id` defaults to `'local'`) |
| Large tool outputs & binary payloads | `BlobStore` (SHA-256 content-addressed) | `blobs/<YYYY-MM>/<sha256>` (auto-externalized > 8 KB) |
| OLAP datasets & Codeflow generations | Embedded DuckDB 2.0 + Parquet | `cache/datasource/slots/<userId>/<dataset>/` (atomic swap) and `cache/datasource/gen/<runId>/<stepId>/` (immutable generations) |
| Full-text / future vector search | `FTS5` today; `sqlite-vec` (or DuckDB `vss`) planned | Re-buildable derived index only |
| Secrets | AES-256-GCM `CredentialVault` | `credentials.enc` + `.master.key` (`0600`; OS Keychain master key planned); never in SQLite, logs, or LLM context |
