# Nango Agent Guidelines

## Positioning & Boundaries

- **Unified server-centric personal & equal-rights small-team AI engineering workbench**: one long-running single-process Node 26 daemon serving personal machines, personal dev servers, and shared internal team servers (1–20 trusted members, equal rights on shared workspace assets with minimal `admin`/`member` separation for user management, shared credentials, and server config — **no hardcoded `local` vs `team` mode split**, capabilities are governed purely by configuration), accessed by a thin Vite + React 19 UI (`localhost:9320` in dev) and multi-client endpoints via a Server Switcher.
- **Full AI engineering lifecycle scope**: architecture & solution design (specialized agents/skills, diagrams, slides), thin CLI/ACP UI bridge for external coding agents (no heavy coding-fleet orchestration), agent/skill/KB/MCP prototyping, 3-tier automated testing (MCP Verification / Agent Eval / Web Auto), deployment & ops (SSH, Docker, K8s maintenance), data analytics (multi-datasource, embedded DuckDB 2.0, offline Sandbox, Code-Mode Workflow), and unified credentials & multi-protocol auth (LLM, Agent, MCP, DB, SSH, S3).
- **Three-tier isolation & unified root (`~/Nango/`)**:
  - **Shared workspace (`~/Nango/space/`)**: local files are the single source of truth — **do not assume Git**; assets may come from local copy, `npx`, URL, or optional Git sync (with optional source provenance for updates).
  - **Per-user scope (`userId`)**: `session.user_id` ownership, personal memory (`users/<userId>/USER.md`), personal credentials (`ownerUserId`), and per-user analytics slots (`slots/<userId>/`).
  - **Per-task scope (`taskId`)**: isolated task/subtask execution state, `workingDir`, `run_event` ledger, and persisted HITL `interaction`s. Runtime state (`nango.db`, `blobs/`, `credentials.enc`, `auth.json`) lives in the sibling **`~/Nango/data/`** directory (hard-blocked from agent FS access via Layer 1 path jail; overrideable via `--home-dir` / `--space-dir` / `--data-dir`).
- **Explicit non-goals**: no Docker-mandatory server mode, no PostgreSQL, no multi-tenant SaaS ownership columns on shared assets, no hierarchical RBAC, no heavy coding-agent fleet orchestrator, no Next.js, no CopilotKit.
- **Strict one-way dependencies**: `shared` ← `kernel` ← `runtime` / `domains` ← `ui` / `desktop`.
  - `packages/shared`: browser + Node compatible (never import Node-only built-ins).
  - `packages/kernel`: **zero third-party runtime dependencies** (`node:*` + `@nango/shared` only). Never import `ai`, `react`, `electron`, `hono`, or protocol SDKs into `kernel`.

## Stack (Node 26 LTS, ESM-only)

- TypeScript `7.1.x` (`strict: true`, `noUncheckedIndexedAccess: true`, `verbatimModuleSyntax: true`).
- OLTP kernel state: native `node:sqlite` (`DatabaseSync`, WAL, `{ allowExtension: true }`, `PRAGMA user_version` migrations). OLAP analytics (P3): embedded DuckDB 2.0 + Parquet.
- Runtime & gateway: Vercel AI SDK `7.x` (`streamText`, `prepareStep`, `onStepEnd`, `toolApproval`, `MockLanguageModelV4`), Hono + `@hono/node-ws`, Zod `4.x`.
- UI: React 19, Vite, Tailwind CSS 4, Zustand, Lucide icons.
- Testing: Vitest `5.x` (unit & integration), Playwright (UI E2E).

## Engineering Principles

- **Pragmatic, not over-theorized or over-engineered**: Design for real desktop workbench needs. Prefer direct, straightforward code first; extract abstractions only when duplication is real and stable.
- **Strict on hard boundaries, lean on soft risks**: Never relax security or durability boundaries (auth, secret isolation, path jail, unattended write approval, crash recovery). Ignore ultra-rare hypothetical edge cases — avoid defensive programming bloat and silent fallback `try/catch` chains; let real errors surface cleanly.
- **Pre-release — no legacy compatibility or test-data migration by default**: This project is still in pre-release development and existing local data is test data. Do not keep compatibility shims, dual-read paths, or old API/schema fallbacks, and do not write migration code to preserve old test data by default. Whenever a breaking schema or API change affects existing local data, prompt the user first so they can decide (typically drop/recreate cleanly).

## Configuration & Secrets Policy

- **Avoid environment variables** in application code. Use sensible hardcoded defaults during bootstrap rather than `process.env.*`.
- **Sensitive configuration** (LLM API keys, agent/MCP tokens, DB/SSH passwords) belongs exclusively in the `credentials` module (AES-256-GCM `CredentialVault` in `~/Nango/data/credentials.enc`; master key currently a `0600` file `~/Nango/data/.master.key`, OS Keychain planned with the desktop shell) — never in env vars, SQLite, `~/Nango/space/`, logs, or LLM context.
- **General configuration** belongs in the `config` module (`~/Nango/space/config/settings.yaml` with a single-source `CONFIG_DEFAULTS` map).
- **Minimal user-facing settings**: Keep internal tuning parameters as reasonable code defaults. Expose only a small, meaningful set of user- or runtime-relevant options (e.g., tool/command timeouts, extra authorized directories, default model/provider).

## Hard Security Rules

1. **Auth gate**: Every `/api/*` route (except `/api/health` and `/api/auth/*`) and `/ws` connection must enforce local or equal-rights team authentication (`LocalAuthManager`) and scope sessions/tasks/interactions/WS events by verified `userId`.
2. **Inbox injection fence**: Never inject raw `inbox` payloads as system or user instructions — always wrap via `formatInboxAsData()` as untrusted tool data.
3. **Approval & hard invariants**: Layer 1 hard invariants (path jail, critical-path delete block, secret isolation, explicit `deny` rules) can never be bypassed. Risk has two levels (`low` / `high`): under default `auto` approval mode, `high`-risk calls (including destructive writes), unattended writes, and writes without `allowWrites` suspend for persisted human approval (`require_approval`) and can never be bypassed by broad `allow` rules. An agent explicitly configured with `approvalMode: "never"` skips HITL prompts; a chat owner may also temporarily override `approvalMode` to `"never"` for interactive tasks (persisted on the task and inherited only by synchronous children, never by schedules/wakes), which still honors operator-configured `policies.yaml` `require_approval` rules and Layer 1 invariants.
4. **No blind crash replay**: Persist `tool.call` before executing tools; after a crash, backfill `INTERRUPTED_TOOL_RESULT` and let the user or Supervisor decide whether to retry.
5. **Secret isolation**: Never persist plaintext credentials into SQLite, workspace files, logs, or LLM context. Shared workspace files reference credentials by logical name, not machine-local random IDs.
6. **Configuration-driven host & network guardrails**: Host `run_cmd` is disabled by default (`host.shell.enabled: false`) and enabled explicitly by the operator when desired; sandbox backend (`pyodide` WASM / container / external) is chosen by deployment config; outbound HTTP guards block non-HTTP(S) schemes and cloud metadata (`169.254.169.254`) while allowing localhost and private LAN services; plaintext `/api/credentials/unlock` is uniformly password-gated per user (`admin` unlocks shared + own personal credentials; `member` unlocks only own personal credentials); WebSockets authenticate via Bearer header, same-origin `HttpOnly` cookie, or short-lived single-use `?ticket=` (never long-lived `?token=`).

## Code Style, Comments & Documentation

- **Concise, self-documenting code**: Prefer clear naming and clean structure over verbose comments. Do not write large comment blocks.
- **Sparse, high-signal comments**: Comments explain **why**, not **what**. Keep only three markers when non-obvious:
  - `// QUIRK:` upstream workarounds or non-obvious runtime behavior.
  - `// SECURITY:` safety constraints and trust boundaries.
  - `// CONTRACT:` externally observable invariants (e.g., transaction atomicity, ordering).
- **No doc section references in comments**: Architecture, workflows, and interface contracts belong in `docs/` (pure English) — never reference specific doc section numbers or headings in code comments, as docs evolve frequently and section pointers go stale.
- **Keep docs in sync**: When changing contracts, schemas, or recovery semantics, update the matching live doc under `docs/` in the same commit.

## UI Dialog & Form Standards

All modal dialogs, forms, and destructive confirmations in `packages/ui` must follow these uniform rules:

1. **Required vs. optional labels**: Mark required fields with a red asterisk (`<span className="ml-0.5 text-destructive">*</span>`) immediately after the label. Never annotate optional fields with `(optional)`.
2. **Missing-field validation**: Use `noValidate` on `<form>`. When submitting with empty required fields, highlight all empty required inputs with `border-destructive ring-1 ring-destructive/40` and focus the first missing input instead of showing `"xxx is required"` alert banners. Reserve error banners for format/business/server errors.
3. **Auto-generated IDs**: When a resource has both a human-readable `Name` and a slug `id`, collect only `Name` in the UI and auto-generate a unique valid slug ID on creation.
4. **Generic action buttons**: Use standard button labels (`Save`, `Cancel`, `Delete`) rather than bespoke variants (e.g. avoid `Save & Discover`).
5. **Unified delete confirmation**: Always use the shared `DeleteConfirmDialog` component for destructive deletions — never `window.confirm()`.

## Verification & Quality Gates

Every change must pass all applicable checks before completion or commit:

1. **Format**: `pnpm format:check` (`oxfmt`, printWidth 100, 2 spaces, LF; run `pnpm format` to auto-fix).
2. **Typecheck**: `pnpm typecheck` (zero TypeScript errors across all workspace packages).
3. **Lint**: `pnpm lint` (`oxlint --deny-warnings`, zero errors/warnings).
4. **Build**: `pnpm build:ui` (production UI bundle compiles with zero errors).
5. **Tests**:
   - `pnpm test:unit` — headless unit tests (`packages/*/tests`).
   - `pnpm test:integration` — cross-package & real-process `SIGKILL` crash-recovery tests (`tests/integration`).
   - `pnpm test:e2e` — Playwright UI end-to-end tests (`tests/e2e`); **required for any UI change and before release**.
   - **Keep tests updated & lean**: Whenever adding or modifying code, check and update the relevant unit, integration, and E2E tests. Keep the test suite concise and low-maintenance — avoid duplicating coverage of the same scenario, prefer cross-cutting tests that verify core flows together, focus on primary paths and hard security/durability boundaries, and skip ultra-rare edge cases (no over-testing).
6. **Commits**: Use Conventional Commits (`feat|fix|refactor|docs|test|chore|perf|build|ci`), keeping each line ≤ 100 characters.
