# Nango Documentation Index

Live docs describe the **current effective contract**. Design trade-offs and open-source comparisons live in `adr/`.

## 01 — Architecture
- [overview.md](./01-architecture/overview.md) — Monorepo layers, one-way dependencies, 8 extension points
- [workspace-and-storage.md](./01-architecture/workspace-and-storage.md) — Default workspace, `workingDir`, SQLite / Blob / DuckDB / S3 split
- [protocol-and-gateway.md](./01-architecture/protocol-and-gateway.md) — `CanonicalEvent`, error contract, security gateway
- [credentials-and-auth.md](./01-architecture/credentials-and-auth.md) — Unified `CredentialVault`, OS Keychain encryption, `AuthResolver` (static / OAuth 2.1 / Token Server / SigV4 / mTLS), and 7-surface leakage defense
- [security-and-guardrails.md](./01-architecture/security-and-guardrails.md) — 5-checkpoint safety pipeline, consolidated `policies.yaml`, Layer 1 hard invariants, 2-tier approval (`auto` / `never`), and optional Decision Model moderation

## 02 — Micro-Kernel
- [README.md](./02-kernel/README.md) — **Micro-Kernel Developer Guide**: architecture, core principles, flows, capabilities, and 8 extension point examples
- [state-machine-and-recovery.md](./02-kernel/state-machine-and-recovery.md) — 7 SQLite tables, migrations, state machine, checkpoints, crash recovery
- [orchestration.md](./02-kernel/orchestration.md) — 7 primitives and multi-paradigm strategies
- [always-on-inbox-outbox.md](./02-kernel/always-on-inbox-outbox.md) — Session Lane scheduler, Inbox deduplication, untrusted framing, Outbox
- [agent-loop-and-context.md](./02-kernel/agent-loop-and-context.md) — AI SDK v7 loop, Steering/Follow-up, 2-tier compaction
- [hitl-interactions.md](./02-kernel/hitl-interactions.md) — Zero-memory persisted approvals and plan confirmation
- [long-running-tasks.md](./02-kernel/long-running-tasks.md) — Async long-running tasks across built-in async tools (MCP Tasks / Sandbox) and external agents (A2A / AG-UI / REST)

## 03 — Protocols
- [mcp-hub.md](./03-protocols/mcp-hub.md) — Internal MCP Hub (`stdio` / `streamable-http`), OpenAPI ingestion, virtual groups, OAuth 2.1 / Token Server, smart tool search (`search_tools` / `call_tool`), and 3-stage guardrails

## 04 — Features
- [skills-and-kb.md](./04-features/skills-and-kb.md) — File-first Agent Skills (multi-target Sandbox / SSH / DB SQL script dispatch + Skills over MCP) and Personal KB (LLM Wiki with progressive navigation & agent-assisted accumulation)

## Architecture Decision Records (ADRs)
- [0000-template.md](./adr/0000-template.md)
- [0001-ts-microkernel-and-electron.md](./adr/0001-ts-microkernel-and-electron.md)
- [0002-sqlite-duckdb-blob-storage.md](./adr/0002-sqlite-duckdb-blob-storage.md)
- [0003-replace-copilotkit-with-ws.md](./adr/0003-replace-copilotkit-with-ws.md)
- [0004-unified-testing-quickjs-judge.md](./adr/0004-unified-testing-quickjs-judge.md)

## Planned Layers (P1–P4)
- `03-protocols/` (`executors.md`, `mcp-hub.md`, `a2a-client.md`)
- `04-features/` (`agents-and-teams.md`, `skills-and-kb.md`, `local-tools-and-sandbox.md`, `datasources-and-duckdb.md`, `workflow-dag.md`, `outcomes-and-sharing.md`, `shared-state-coediting.md`, `testing-platform.md`)
- `05-guides/` (`extension-development.md`, `testing-and-verification.md`, `coding-conventions.md`)
