# ADR-0005: Equal-Rights Small-Team Shared Workbench & Git Asset Sync

> **Status note (2026-12-28)**: Decision 4 is superseded — there is no `deploymentMode`; host capabilities are purely configuration-driven (`host.shell.enabled`, `host.authorized_paths`, `sandbox.mode`, …), and Git sync is optional rather than assumed. The shared workspace now lives at `~/Nango/space/`. Gate G is now implemented: `auth.json` v2 stores email-keyed `users[]` with minimal `admin` / `member` roles (`admin` manages users, shared credentials, and `PATCH /api/config`; workspace assets remain equal-rights; pre-created/reset users must change temporary passwords before accessing `/api/*` or `/ws`; WS uses Bearer header, cookie, or single-use `?ticket=`). The Server Switcher and remaining P2.5 items are still pending.

- **Status**: Accepted
- **Date**: 2026-12-22

## Context
Nango V2 initially targeted a single-user local desktop workbench after dropping V1's heavy Docker + PostgreSQL 18 + hierarchical RBAC (`owner_id` / `visibility` / `admin`-`editor`-`user`). However, real internal usage also calls for a lightweight shared Linux server for 5–20 trusted engineers who want to collaborate on shared Agents, Skills, KB, Workflows, MCP configs, and Test Suites while keeping personal desktop workbenches fast and offline-capable.

Reintroducing V1's PostgreSQL stack, role matrices, asset visibility filters, or building a bespoke "desktop ↔ server" publishing protocol would recreate the exact complexity explosion V2 set out to eliminate.

## Decision
1. **Single-process Node 26 + `node:sqlite` WAL for both local and small-team modes**: An AI workbench spends ~99% of wall time waiting on LLM, network, and DB I/O. SQLite WAL with `busy_timeout = 5000` handles 5–20 concurrent internal users without PostgreSQL.
2. **Equal-rights model with a single ownership anchor (`session.user_id`)**: All authenticated members share identical capabilities over workspace assets (zero RBAC, zero `visibility` columns). Only `session` adds `user_id TEXT NOT NULL DEFAULT 'local'`; the other 6 kernel tables derive ownership via `JOIN session`. Subtask child sessions inherit parent `userId`, `LaneScheduler` enforces `maxConcurrentRunsPerUser`, and `RuntimeGateway` scopes REST/WS/events by `(userId, sessionId)`.
3. **Git for distributed asset sharing + UI Server Switcher**: Shared file-first assets under `~/Nango/space/` sync across local desktops and the shared Linux server via Git (with `config/settings.yaml`, `users/<userId>/USER.md`, `artifacts/`, and `exports/` gitignored). Workspace files reference credentials by stable logical name rather than machine-local random IDs. The same desktop/web UI switches between local (`127.0.0.1:9310`) and team HTTPS endpoints via a lightweight Server Switcher.
4. **Hardened `deploymentMode: "team"` baseline**: On a shared Linux host, disabling `run_cmd` alone is insufficient. Team mode enforces four coupled host locks (Layer 1 `run_cmd` deny, restricted `local-fs` writes, no dynamic UI `stdio` MCP registration, SSRF protection) plus two-tier vault handling (non-admin plaintext `unlock` disabled; optional `ownerUserId` for personal OAuth tokens).
5. **Deliver Small-Team MVP at P2.5**: Rather than deferring team support until P4 (which would cause rework across OAuth, DataSource slots, Memory, and Testing), ship the small-team MVP immediately after P2 so P3 builds data, Canvas, and testing features natively multi-user-safe.

## Consequences
- Preserves V2's minimal architecture and zero-PostgreSQL deployment across both personal laptops and team Linux servers.
- Eliminates cross-user session/approval leakage and single-user scheduler starvation with minimal kernel surface (~100 lines).
- Requires disciplined separation between Git-tracked team assets and local/runtime files, plus logical-name `credentialRef` conventions.
