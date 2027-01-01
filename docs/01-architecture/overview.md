# Architecture Overview

Server-centric personal and equal-rights small-team distributed AI engineering workbench (1–20 trusted members, no hardcoded local vs. team mode, zero RBAC/visibility, 3-tier isolation: shared local `~/Nango/space/` → per-user `userId` → per-task `taskId`, sibling runtime/secret dir `~/Nango/data/`; source-agnostic local files with optional Git sync) built around a small pure-TS micro-kernel with strict one-way dependencies and a thin multi-client UI.

## Core Engineering Scope
- **Solution Design**: Specialized agents/skills for architecture, design reviews, diagrams, and slides.
- **External Coding Agents**: Thin UI & `Executor` bridge (`cli` / `acp`) to locally installed coding agents without heavy fleet orchestration.
- **AI Prototyping & Testing**: File-first Agents, Skills, KB, MCP Hub, and unified 3-tier automated testing (MCP Verification / Agent Evaluation / Web Auto).
- **Ops & Analytics**: Controlled SSH / Docker / K8s operations, multi-datasource adapters, embedded DuckDB 2.0, offline code sandbox, and Codeflow deterministic analysis flows.
- **Credentials & Auth**: Unified encrypted `CredentialVault` and multi-protocol `AuthResolver` (LLM, Agents, MCP/OpenAPI today; DB/SSH read the vault directly; S3 planned) across Linux, Windows, and macOS.

```text
apps/desktop (planned)  Electron shell: tray, OS notifications, Keychain, daemon lifecycle
packages/ui             React 19 + Vite + Zustand + WS client (Server Switcher planned, P2.5)
packages/domains/*      mcp-hub, executors, datasource, sandbox, ssh, local-fs
                        (planned: codeflow, testing, artifacts)
packages/runtime        AI SDK v7 loop, steering, compaction, strategies, gateway, credentials,
                        guardrails, workspace, skills, kb, memory, triggers
packages/kernel         Zero-dep micro-kernel: 7 core tables (+ mcp_tool_history, schedule_state,
                        FTS5 session_message_fts), recovery, lanes, inbox/outbox, 7 primitives
packages/shared         CanonicalEvent, WS protocol, record contracts, config defaults,
                        8 extension interfaces
```

## Eight First-Class Extension Points (`@nango/shared`)
1. `Executor` — `builtin`, `a2a`, `agui`, `rest`, `cli` (planned: `acp`, `codeflow`)
2. `OrchestrationStrategy` — `react`, `supervisor` and `plan_execute` (DAG waves, no auto re-plan), custom
3. `ToolProvider` — MCP Hub (incl. OpenAPI), Skills, KB, Memory, Schedules, DataSource, SSH, Sandbox, Local FS
4. `Trigger` — `ScheduleTrigger` (implemented); planned: `heartbeat`, `file_watch`, `webhook`, `git_ci`
5. `DeliveryChannel` — `OutboxDispatcher` channel registry only; planned: `desktop`, `slack`, `teams`, `email`, `webhook`
6. `OutcomeRenderer` (planned) — one registry shared by Canvas and Artifacts: A2UI v1.0 (`@a2ui/react` + ECharts/Plotly), HTML/MCP Apps sandbox iframe, image, table, slides, Diff/Terminal
7. `UIAutomationDriver` (planned) — Playwright library worker pool (default), Midscene, Stagehand
8. `ArtifactStorage` & `SharePublisher` (planned) — `local-fs`, `s3`/MinIO, `lan-http`, `s3-link`

`OutcomeRenderer` (#6) and `ArtifactStorage` (#8, `local-fs`) are defined in `packages/shared/src/extensions.ts` and implemented for Canvas & Artifacts; `UIAutomationDriver` (#7) and `SharePublisher` (#8) remain planned.
