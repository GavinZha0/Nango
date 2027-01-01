# Testing Architecture & Roadmap

This document describes Nango's **effective testing architecture** across unit (L1), black-box integration (L2), browser E2E (L3), and live smoke (L4) layers, together with the remaining test coverage roadmap.

## 1. Core Principles

1. **Deterministic & offline by default**: Every PR-gating test runs locally with zero external network calls, no live LLM providers, and no access to the developer's `~/Nango`.
2. **Real where cheap, fake only at external boundaries**: `node:sqlite`, the local filesystem, Hono HTTP, WebSocket, and `createRuntime()` are always real. Only external process/network boundaries (LLM providers, MCP servers, remote external agents, and wall-clock time) are faked.
3. **Zero test hooks in production code**: No `/e2e/reset` endpoints and no `NANGO_TEST_*` switches inside `packages/*/src`. Fakes plug into public seams (`CredentialVault` `metadata.baseUrl`, MCP server configs, `CreateRuntimeOptions`, `--home-dir` / `--data-dir` / `--space-dir`).
4. **Black-box first for hard contracts**: Security and durability invariants (auth gate, cross-user isolation, secret isolation, HITL persistence across restart, `SIGKILL` crash recovery) are verified against a real daemon over HTTP/WS rather than internal wiring.
5. **Isolated state per test**: Because Nango's entire state lives in a single root directory (`space/` + `data/`), isolation is a fresh temp directory and cleanup is deleting that directory—no database mocks and no name-prefix sweepers.
6. **Tests are production-grade code**: Every test file across all packages and `tests/` is strictly type-checked (`pnpm typecheck`), linted (`pnpm lint`), and formatted (`pnpm format:check`).

## 2. Test Layers

| Layer | Location | Scope | Real | Faked | Command |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L1 Unit** | `packages/*/tests/**/*.test.ts`, `packages/domains/*/tests/**/*.test.ts` | Single-module logic: kernel store/lifecycle/recovery, path jail, net guard, shell/SQL/sandbox/SSH guards, prompt composer, redactors, strategies | `node:sqlite`, temp fs | `scriptedModel()` (AI SDK `MockLanguageModelV4`), fake timers | `pnpm test:unit` |
| **L2 Integration** | `tests/integration/**/*.test.ts` | Black-box daemon contracts: auth gate, admin/member isolation, secret isolation, HITL restart, `SIGKILL` recovery, MCP Hub & datasource protocols | `createRuntime().start(0)`, HTTP, WS, child processes | `fake-llm-server`, `fake-mcp-server`, in-process HTTP fakes | `pnpm test:integration` |
| **L3 E2E** | `tests/e2e/**/*.spec.ts` | Critical end-to-end user journeys in Chromium | `dev-server.ts`, Vite UI, Chromium | `fake-llm-server` CLI | `pnpm test:e2e` |
| **L4 Live Smoke** | `tests/smoke/**` & `live`-tagged suites | Live provider, public MCP, and remote DB/SSH compatibility | Everything | Nothing | `pnpm test:live`, `pnpm smoke:llm` |

**Placement & organization rules**:
- Needs HTTP/WS, multiple users, or daemon restart → **L2** (`tests/integration/{security,runtime,domains,kernel,recovery}/`).
- Needs a browser for a user journey → **L3** (`tests/e2e/{auth,workbench}/`; keep concise and never duplicate permission matrices or edge cases from L2).
- Pure module/adapter logic → **L1**, strictly mirroring each package's `src/` tree:
  - `packages/shared/tests/` — shared Zod contracts and security lexers (`shell-guard.test.ts`, `schemas.test.ts`).
  - `packages/kernel/tests/` — split by kernel concern (`db-store`, `primitives`, `security`, `recovery`, `scheduler-inbox`, `net-guard`).
  - `packages/domains/<domain>/tests/` — each domain package owns its own unit tests (zero `@nango/runtime` imports).
  - `packages/runtime/tests/{config,gateway,guardrails,harness,tools,triggers,workspace}/` — mirrored to `runtime/src/`.
  - `packages/ui/tests/` — pure TS helpers and Zustand stores (runs in Node without jsdom).
- Name test files after **feature modules**, never historical milestones or phases (`p13a`, `3a`, `t5`). Keep each `it(...)` focused on one clear behavior and stay restrained on ultra-rare error branches.

## 3. Shared Testkit (`@nango/testkit`)

`tests/testkit` is a private workspace package registered in `pnpm-workspace.yaml` and linked as a root `devDependency` (avoiding cyclic workspace dependencies). Subpath exports enforce dependency hygiene:

| Subpath | Module | Vitest-free? | Responsibility |
| :--- | :--- | :---: | :--- |
| `@nango/testkit/core` | `src/core/index.ts` | No (`onTestFinished`) | `tempRoot()` (auto-cleanup with Windows retry), `uniqueId()`, `waitFor()` — zero `@nango/*` imports |
| `@nango/testkit/llm` | `src/llm/index.ts` | Yes | `scriptedModel()` + `turn` (`text`, `reasoning`, `toolCall`, `error`) over `MockLanguageModelV4`; fails loudly when exhausted |
| `@nango/testkit/fake-llm/server` | `src/fake-llm-server/server.ts` | **Yes** | Pure Node OpenAI-compatible HTTP server (`/v1/chat/completions` SSE + JSON, `/v1/models`, `/health`, `/__enqueue`, `/__requests`, `/__reset`), `fakeTurn`, and inline directives (`[[tool:...]]`, `[[error:...]]`, `[[slow]]`). Used by CLI and Playwright E2E. |
| `@nango/testkit/fake-llm` | `src/fake-llm-server/index.ts` | No (`onTestFinished`) | Thin Vitest wrapper around `fake-llm/server` with automatic teardown |
| `@nango/testkit/fake-mcp` | `src/fake-mcp-server/index.ts` | No (`onTestFinished`) | Zero-dependency MCP JSON-RPC 2.0 fixture server (`echo`, `add`, `fails`) supporting both Streamable HTTP (`startFakeMcpHttp`) and stdio (`fakeMcpStdioCommand`) |
| `@nango/testkit/runtime` | `src/runtime/index.ts` | No (`onTestFinished`) | `startTestRuntime()` wrapping real `createRuntime({ watchWorkspace: false, warmUp: false }).start(0)`, `ApiClient`, `WsClient` (buffered event queue, `rpc()`, `waitForEvent()`), `admin()`, `member()`, `login()`, `restart()` |
| `@nango/testkit/seed` | `src/seed/index.ts` | Yes | Zod-validated `agentDef()` and `llmCredential()` factories |

## 4. Tooling, Tags, Typechecking & CI

### Vitest Projects & Tags (`vitest.config.ts`)
- Two projects: `unit` (default pool, 15s timeout) and `integration` (`pool: "forks"`, 30s timeout).
- Strict native Vitest 5 tags (`strictTags: true`):
  - `slow` (60s timeout): Pyodide warm-up, DuckDB, or large fixtures (`pnpm test:slow`).
  - `live`: Real LLM providers, public MCP servers, or remote hosts (`pnpm test:live`).
- Default `pnpm test`, `pnpm test:unit`, and `pnpm test:integration` exclude both via `--tagsFilter "!slow && !live"`.

### Strict Typechecking Across All Tests
- Every workspace package `tsconfig.json` (including `packages/runtime`, `packages/kernel`, `packages/shared`, `packages/domains/*`, and `tests/testkit`) includes its `tests/**/*.ts` directory.
- Root `tsconfig.tests.json` checks `tests/integration/**/*.ts`, `tests/e2e/**/*.ts`, and `tests/smoke/**/*.ts`.
- `pnpm typecheck` executes `pnpm -r typecheck && tsc -p tsconfig.tests.json --noEmit`.

### Playwright E2E Architecture (`playwright.config.ts`)
- Three managed `webServer` processes on dedicated local ports (`reuseExistingServer: false`):
  1. `fake-llm-server` CLI (`127.0.0.1:9339/health`)
  2. Runtime daemon (`127.0.0.1:9319/api/health`, isolated temp `--data-dir` and `--space-dir` under `NANGO_E2E_ROOT`)
  3. Vite UI (`localhost:9329`, proxying `/api` and `/ws` via `NANGO_RUNTIME_ORIGIN`)
- Projects: `setup` (UI admin bootstrap + API baseline seeding of `e2e-fake-llm` credential & `supervisor` agent + `storageState`), `workbench` (authenticated), and `auth` (unauthenticated).
- Shared `tests/e2e/fixtures.ts` provides `fakeLlm` (cross-process control over `/__enqueue`, `/__requests`, `/__reset` with per-test reset) and `uid()`.
- UI testability conventions: prefer `getByRole` / `getByLabel` / `getByPlaceholder`; use semantic `data-testid` only where no accessible handle exists; never weaken product validation or filtering for test convenience; always use web-first assertions (no `waitForTimeout`).
- Note on Windows: Playwright invokes `globalTeardown` before stopping `webServer`, so `tests/e2e/teardown.global.ts` performs best-effort cleanup with retry.

### CI Workflows (`.github/workflows/`)
- `ci.yml` (`verify` on PR + `main`): `format:check`, `lint`, `typecheck` (all packages + all tests), `build:ui`, `pnpm test`.
- `ci.yml` (`os-matrix` on push to `main`): runs `pnpm test` on `macos-latest` and `windows-latest` to catch OS-specific path jail, SQLite lock, and line-ending issues.
- `e2e.yml` (`e2e` on PR + `main`): installs Chromium and runs `pnpm test:e2e`, uploading `playwright-report` on completion.

## 5. Current Coverage Snapshot

- **L1 Unit** (39 files / 141 tests):
  - `packages/shared/tests/` (2 files): shell guardrails matrix, Zod contracts (`WsClientMessage`, `MessageAttachment`, `CreateCredentialRequest`, `AgentDefinition`, `ScheduleConfig`).
  - `packages/kernel/tests/` (6 files): `db-store`, `primitives`, `security`, `recovery`, `scheduler-inbox`, `net-guard`.
  - `packages/domains/*/tests/` (5 files): `datasource`, `executors`, `local-fs`, `sandbox`, `ssh`.
  - `packages/runtime/tests/` (24 files across `config/`, `gateway/`, `guardrails/`, `harness/`, `tools/`, `triggers/`, `workspace/`): config/vault, auth resolver, gateway RPC, auth rate limiter, guardrails catalog/privacy/stream-redactor, agent loop, orchestration delegation & strategies, interactions, prompt composer, transcript compaction, runtime defaults, invoker security, tool outcomes, MCP Hub, schedules, async poller, proactive rule engine, workspace, skills, KB, memory.
  - `packages/ui/tests/` (2 files): pure `lib/` helpers (`router`, `task-meta`, `provider-catalog`) and `store/coediting` (Editor Registration Stack, draft sanitization, `client_tool` dispatch).
- **L2 Integration** (11 files / 19 tests):
  - `security/auth-gate.test.ts` — auto-enumerated `/api/*` 401 gate, admin-only 403, temp-password gate, WS `?ticket=` / `?token=` / `Bearer`, login & credential unlock 429 rate limiting.
  - `security/user-isolation.test.ts` — admin vs member isolation across board, sessions, WS events, credentials unlock, `USER.md`, and background task notifications.
  - `security/secret-isolation.test.ts` — end-to-end vault secret non-leakage across outbound LLM requests, WS frames, and SQLite `run_event`.
  - `security/proactive-injection.test.ts` — proactive rule trigger → untrusted `read_inbox` tool framing → `inbox.injected` ledger → reload safety across daemon restart.
  - `recovery/hitl-restart.test.ts` — write-tool approval suspension, full daemon restart, approve & deny paths.
  - `kernel/orchestration-recovery.test.ts` — real child-process `SIGKILL` crash recovery, `plan_execute`, `join_all`, steering, handoff.
  - `domains/mcp-hub.test.ts` — Streamable HTTP + vault bearer auth + Inspector + agent chat tool call + stdio MCP.
  - `domains/datasource-sqlite.test.ts` — SQLite connection test, table discovery, schema cache, `dataDir` path jail.
  - `runtime/chat-smoke.test.ts` — WS streaming text and streaming tool-call round-trip via `@ai-sdk/openai-compatible`.
  - `runtime/workspace-crud.test.ts` — table-driven CRUD ↔ disk reload across all 8 workspace asset families + Skills/KB file operations.
  - `runtime/ws-lifecycle.test.ts` — `run.start` `clientRequestId` dedupe, reconnect `afterEventId` catch-up, mid-flight `task.cancel`, and `task.retry`.
- **L3 E2E** (7 spec files / 11 tests): first-run admin setup, auth login/logout, WS streaming chat + reload + background notification bell + Tasks `Background`/`All` filter, HITL approve/reject journey, guardrails map/audit + blocked input recovery + prompt preview, credentials create/unlock + settings + agent editor, users CRUD + profile memory + audit log, and team member forced password change + isolated workbench.

## 6. Roadmap: Next Test Improvements & Coverage Expansion

### Priority 1 — Domain & Nightly Expansion
- `executors` L2 against in-process HTTP fakes (A2A two-stage discovery + streaming + HITL resume + cancel, AG-UI stream, REST job poll).
- `mcp-hub` reconnect after server restart and OpenAPI SSRF guard on server URLs.
- `sandbox` Pyodide WASM execution with read-only mounts and timeout (tagged `slow`).
- Scheduled `nightly` CI workflow running `pnpm test:slow` and opt-in `pnpm test:live` (non-blocking, credentials from CI secrets).

### Priority 2 — Planned Features (Ship Tests in Same PR)
- Keep L3 E2E lean while UI evolves; add targeted journeys once feature UIs stabilize (MCP/DataSource config, Schedules Run Now, run cancellation & interactive choice cards).
- As planned features land (**Codeflow**, **Canvas/Artifacts**, **3-tier Testing Platform**, **Desktop Electron shell / OS Keychain**, **Heartbeat/Webhook triggers**, **ACP executor**, **Server Switcher**), ship matching L1/L2 contract tests and one L3 journey per feature in the same PR.
