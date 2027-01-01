# Nango Documentation Index

Live docs describe the **current effective contract**. Design trade-offs and open-source comparisons live in `adr/`.

## 01 — Architecture
- [overview.md](./01-architecture/overview.md) — Monorepo layers, one-way dependencies, 8 extension points (implemented vs. planned)
- [workspace-and-storage.md](./01-architecture/workspace-and-storage.md) — Default workspace, `workingDir`, SQLite / Blob / DuckDB / S3 split
- [protocol-and-gateway.md](./01-architecture/protocol-and-gateway.md) — `CanonicalEvent`, error contract, security gateway
- [credentials-and-auth.md](./01-architecture/credentials-and-auth.md) — Unified `CredentialVault` (AES-256-GCM, file master key; OS Keychain planned), `AuthResolver` (static / OAuth client credentials / OAuth 2.1 PKCE refresh / Token Server; SigV4 / mTLS planned), and 7-surface leakage defense
- [security-and-guardrails.md](./01-architecture/security-and-guardrails.md) — 5-stage safety pipeline, 13-checkpoint Guardrail Map & Audit UI, consolidated `policies.yaml` with sensitive-data & privacy rules, Layer 1 hard invariants + domain-owned `ToolProvider.guards()`, approval classification with `auto`/`never` modes, and planned Decision Model moderation
- [team-and-distributed-workbench.md](./01-architecture/team-and-distributed-workbench.md) — Equal-rights small-team Linux server mode (`session.user_id`, zero RBAC), Server Switcher topology, optional Git-based asset distribution, and configuration-driven security baseline (no hardcoded local/team mode)
- [testing-architecture.md](./01-architecture/testing-architecture.md) — L1/L2/L3/L4 testing architecture, `@nango/testkit` harness (`fake-llm-server`, `fake-mcp-server`, `startTestRuntime`), Vitest projects & strict tags, Playwright E2E setup, CI gates, and coverage roadmap
- [desktop-shell.md](./01-architecture/desktop-shell.md) — **Planned** thin Electron wrapper (< 500 LOC): Node 26 sidecar supervision, tray residency with window-close RAM reclamation, OS Keychain (`safeStorage`) bridge, native notifications, and packaging

## 02 — Micro-Kernel
- [README.md](./02-kernel/README.md) — **Micro-Kernel Developer Guide**: architecture, core principles, flows, capabilities, and 8 extension point examples
- [state-machine-and-recovery.md](./02-kernel/state-machine-and-recovery.md) — 7 core SQLite tables (+ migration-added tables), migrations, state machine, checkpoints, crash recovery
- [orchestration.md](./02-kernel/orchestration.md) — 7 primitives and multi-paradigm strategies
- [always-on-inbox-outbox.md](./02-kernel/always-on-inbox-outbox.md) — Session Lane scheduler, Inbox deduplication, untrusted framing, Outbox
- [agent-loop-and-context.md](./02-kernel/agent-loop-and-context.md) — AI SDK v7 loop, Steering/Follow-up, 2-tier compaction
- [hitl-interactions.md](./02-kernel/hitl-interactions.md) — Zero-memory persisted approvals and plan confirmation
- [long-running-tasks.md](./02-kernel/long-running-tasks.md) — Async long-running tasks across built-in async tools (MCP Tasks / Sandbox) and external agents (A2A / AG-UI / REST)

## 03 — Protocols
- [executors-and-a2a.md](./03-protocols/executors-and-a2a.md) — Unified external `Executor` contract (`a2a` v1.0+, `agui`, `rest`, `cli`, `acp`), uniform `{agentId}` template addressing, two-stage A2A discovery, sleep-and-wake polling, HITL resume, and crash recovery
- [mcp-hub.md](./03-protocols/mcp-hub.md) — Internal MCP Hub (`stdio` / `streamable-http`), OpenAPI ingestion, virtual groups, OAuth 2.1 / Token Server, smart tool search (`search_tools` / `call_tool`), and 3-stage guardrails

## 04 — Features
- [agents-orchestration-teams.md](./04-features/agents-orchestration-teams.md) — File-first Agents & roles (`supervisor`/`specialist`/`tester`/`evaluator`), cache-friendly modular Prompt Assembly, Supervisor multi-paradigm orchestration, and pluggable leader-led Teams (P4)
- [memory-and-context.md](./04-features/memory-and-context.md) — File-first cross-session Memory (`USER.md` / `MEMORY.md`, frozen snapshots, hard budgets) and watermark-based two-tier Context Compaction
- [skills-and-kb.md](./04-features/skills-and-kb.md) — File-first Agent Skills (multi-target Sandbox / SSH / DB SQL script dispatch + Skills over MCP) and Personal KB (LLM Wiki with progressive navigation & agent-assisted accumulation)
- [shared-state-coediting.md](./04-features/shared-state-coediting.md) — Ambient `WorkspaceContext`, dual editing modes (Draft Co-Editing vs. Autonomous Batch Save), WebMCP-aligned `ClientToolRegistry`, targeted WS RPC, and A2UI-powered persisted chat interactions
- [local-tools-ssh-sandbox.md](./04-features/local-tools-ssh-sandbox.md) — Lean 5-tool local FS + optional CLI (`run_cmd`), file-first SSH host management (strict host-key pinning, pooling, SFTP), and offline dual-mode code sandbox (Pyodide WASM default + optional offline container), plus the planned browser tools for chat agents (wrapping `playwright-cli`)
- [datasources-and-codeflow.md](./04-features/datasources-and-codeflow.md) — Native-pushdown multi-source DB adapters, DuckDB 2.0 + immutable Parquet generations, and Codeflow: QuickJS-orchestrated deterministic analysis flows (`nango.sql/python/mcp`) rendered as one A2UI view, with step lineage & explicit snapshots
- [canvas-artifacts-sharing.md](./04-features/canvas-artifacts-sharing.md) — Session-scoped **Canvas** panel and chat-vs-Canvas placement rules, one renderer registry shared with Artifacts, official `@a2ui/react` + Nango catalog (ECharts `Chart`, Plotly `PlotlyChart`, `DataTable`, `KpiCard`), sandboxed HTML and MCP Apps (`interactiveUi` per server), snapshot-only Artifacts (files + SQLite index, versions, folders), and later read-only sharing
- [triggers-board-observability.md](./04-features/triggers-board-observability.md) — Cron-free DST-safe `ScheduleTrigger`, `HeartbeatTrigger`, unified Task Board with inline HITL, `outbox`-backed Notification Center, and local-first `run_event` Trace forensics
- [testing-platform.md](./04-features/testing-platform.md) — Unified 3-tier testing engine (`verification` / `evaluation` / `web-auto` via `UIAutomationDriver`), immutable plans, QuickJS WASM assertions, tool-less LLM & decision-model judges with 0–1 scoring; runs only execute cases, while analysis, reports, and case fixes are done afterwards by agents
- [semantic-layer.md](./04-features/semantic-layer.md) — **Proposed** (not implemented): file-first business semantics (entities, metrics, relationships, verified queries) mounted on data sources with progressive disclosure to agents
- [voice-and-web-search.md](./04-features/voice-and-web-search.md) — Three-stage decoupled Voice (Client-VAD + local SenseVoice / AI SDK ASR-TTS) and MCP-first Web Search (SearXNG / Jina / Exa / Tavily / Brave via MCP Hub & OpenAPI)

## Reviews
- [2026-12-28-consolidated-final-review.md](./reviews/2026-12-28-consolidated-final-review.md) — Design rationale and evidence (frozen)

## Architecture Decision Records (ADRs)
- [0000-template.md](./adr/0000-template.md)
- [0001-ts-microkernel-and-electron.md](./adr/0001-ts-microkernel-and-electron.md)
- [0002-sqlite-duckdb-blob-storage.md](./adr/0002-sqlite-duckdb-blob-storage.md)
- [0003-replace-copilotkit-with-ws.md](./adr/0003-replace-copilotkit-with-ws.md)
- [0004-unified-testing-quickjs-judge.md](./adr/0004-unified-testing-quickjs-judge.md)
- [0005-equal-rights-team-and-git-sync.md](./adr/0005-equal-rights-team-and-git-sync.md)
- [0006-execution-contracts-and-approval-policy.md](./adr/0006-execution-contracts-and-approval-policy.md)

## Planned Guides (`05-guides/`, P1–P4)
- `05-guides/` (`extension-development.md`, `testing-and-verification.md`, `coding-conventions.md`)
