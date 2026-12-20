# ADR-0002: Pure `node:sqlite`, Blob Externalization, and DuckDB OLAP Split

- **Status**: Accepted
- **Date**: 2026-12-20

## Context
Running embedded PostgreSQL 18 in a personal desktop app added hundreds of MB of binary weight and daemon fragility. At P0 verification time, `drizzle-orm@0.45.4` did not export `drizzle-orm/node-sqlite`, while `1.0.0-rc` remained pre-release.

## Decision
1. **OLTP kernel state** uses **Node 26 native `node:sqlite` (`DatabaseSync`) directly** with zero ORM dependency:
   - WAL mode, foreign keys ON, 5s busy timeout.
   - Explicit `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` transactions via `KernelDb.tx()`.
   - Opened with `{ allowExtension: true }` so future `sqlite-vec` + `FTS5` hybrid vector search loads without schema churn.
2. **Oversized payloads** (> 8 KB text/JSON or binary bytes) are automatically externalized by `BlobStore` to `<dataDir>/blobs/<YYYY-MM>/<sha256>`, leaving a compact preview and `BlobRef` pointer in `run_event`.
3. **OLAP analytics** (P3) stays on embedded **DuckDB 2.0 + Parquet** — never mixing high-frequency kernel transactions into DuckDB or big analytical datasets into SQLite.
4. **Artifacts** (P3/P4) use pluggable `ArtifactStorage` (local-fs first, S3/MinIO later) and `SharePublisher` (LAN read-only `/s/<token>` or S3 static web links).

## Consequences
- `@nango/kernel` has zero external runtime dependencies and runs fast synchronous ACID transactions.
- Chat history and tool calls live in the same transactional ledger as `step_cursor`, `interaction`, and `outbox`, avoiding JSONL half-write tearing.
- Dropping Drizzle inside `kernel` eliminated an RC dependency and kept the 7-table persistence layer concise (~250 lines).
