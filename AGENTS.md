# Nango Agent Guidelines

## Positioning & Boundaries
- Single-user, local-first desktop workbench (macOS / Windows). No Docker server mode, no RBAC, no multi-tenant ownership columns.
- `packages/kernel` has **zero third-party runtime dependencies** (`node:*` + `@nango/shared` only). Never import `ai`, `react`, `electron`, `hono`, or protocol SDKs into `kernel`.
- Strictly one-way dependencies: `shared` ← `kernel` ← `runtime` / `domains` ← `ui` / `desktop`.

## Stack (Node 26 LTS, ESM-only)
- TypeScript `7.1.x` (`strict: true`, `noUncheckedIndexedAccess: true`, `verbatimModuleSyntax: true`, `"types": ["node"]`).
- SQLite via native `node:sqlite` (`DatabaseSync`, WAL, `{ allowExtension: true }`) for OLTP kernel state; DuckDB + Parquet reserved for OLAP analytics (P3).
- Vercel AI SDK `7.x` (`streamText`, `prepareStep`, `onStepEnd`, `toolApproval`, `MockLanguageModelV4`).
- Vitest `5.x`.

## Hard Security Rules
1. Never inject raw `inbox` payloads as system or user instructions — always wrap via `formatInboxAsData()` as untrusted tool data.
2. Unattended/background writes must suspend for persisted human approval (`require_approval`), never silently execute.
3. Never blindly replay side-effectful tool calls after a process crash — backfill `INTERRUPTED_TOOL_RESULT` and let user/supervisor decide.
4. Secrets stay in OS Keychain / env; never persist plaintext credentials into SQLite or LLM context.

## Style & Documentation
- Keep code concise and direct. Ignore ultra-rare hypothetical edge cases and avoid defensive `try/catch` boilerplate.
- Keep comments sparse and high-signal: a 1-line doc pointer at file top plus `// QUIRK:`, `// SECURITY:`, or `// CONTRACT:` when non-obvious. Put design explanations in `docs/`.
- When changing contracts, schemas, or recovery semantics, update the matching doc under `docs/01-architecture/` or `docs/02-kernel/` in the same commit.
