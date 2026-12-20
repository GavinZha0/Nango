# ADR-0001: TypeScript Micro-Kernel & Open-Source Synthesis

- **Status**: Accepted
- **Date**: 2026-12-20

## Context
Nango v1 relied on a black-box CopilotKit runtime wrapped in Next.js + PostgreSQL + Docker RBAC. It could not sustain long-running durable tasks, persisted approvals, multi-paradigm orchestration, or always-on wake loops.

## Decision
Build a clean v2 monorepo in **full-stack TypeScript (Node 26 LTS, ESM-only, TypeScript 7.1)** with a **self-owned, dependency-free micro-kernel** (`packages/kernel`) paired with **Vercel AI SDK v7** (`packages/runtime`).

### Distilled Open-Source Learnings
| Source | Adopted | Rejected |
|---|---|---|
| **Holon** | Explicit `task` (WorkItem) lifecycle, `wait_for` zero-token sleep, durable `inbox` with untrusted-data framing and zero always-on prompt tax | Rust rewrite across TS domain libraries |
| **OpenClaw** | Single-process daemon mindset, strict per-session FIFO **Lane Queue**, global concurrency cap, cron/heartbeat triggers | Full heavy multi-channel gateway fork |
| **pi-agent-core** | Dual **Steering / Follow-up** turn queues, boundary-safe context transformation & compaction | Replacing AI SDK v7 provider/approval ecosystem |
| **Vercel AI SDK v7** | Stable `prepareStep`, `onStepEnd`, native call-level `toolApproval` (`user-approval` / `approved` / `denied`), `MockLanguageModelV4` | Delegating task/inbox/orchestration semantics to a framework |

Rust was evaluated and deferred: 99% of workbench latency is I/O (LLM, DB, MCP, subprocesses), while key dependencies (Pyodide WASM sandbox, Vertica/enterprise DB drivers, latest AI/MCP/A2A SDKs) are native to Node/TS. The Daemon + WebSocket boundary preserves the option to swap the desktop shell to Tauri v2 later.

## Consequences
- `packages/kernel` stays ~1,000–1,500 lines of pure, headless-testable TS with zero third-party runtime dependencies.
- All external agent harnesses (OpenCode, Goose, Claude Code, Codex) remain pluggable via `Executor` rather than becoming core lock-in.
