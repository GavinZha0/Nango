# Nango Documentation Index

Live docs describe the **current effective contract**. Design trade-offs and open-source comparisons live in `adr/`.

## 01 — Architecture
- [overview.md](./01-architecture/overview.md) — Monorepo layers, one-way dependencies, 8 extension points
- [workspace-and-storage.md](./01-architecture/workspace-and-storage.md) — Default workspace, `workingDir`, SQLite / Blob / DuckDB / S3 split
- [protocol-and-gateway.md](./01-architecture/protocol-and-gateway.md) — `CanonicalEvent`, error contract, security gateway

## 02 — Micro-Kernel
- [README.md](./02-kernel/README.md) — **Micro-Kernel Developer Guide**: architecture, core principles, flows, capabilities, and 8 extension point examples
- [state-machine-and-recovery.md](./02-kernel/state-machine-and-recovery.md) — 7 SQLite tables, migrations, state machine, checkpoints, crash recovery
- [orchestration.md](./02-kernel/orchestration.md) — 7 primitives and multi-paradigm strategies
- [always-on-inbox-outbox.md](./02-kernel/always-on-inbox-outbox.md) — Session Lane scheduler, Inbox deduplication, untrusted framing, Outbox
- [agent-loop-and-context.md](./02-kernel/agent-loop-and-context.md) — AI SDK v7 loop, Steering/Follow-up, 2-tier compaction
- [hitl-interactions.md](./02-kernel/hitl-interactions.md) — Zero-memory persisted approvals and plan confirmation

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
