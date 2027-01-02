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
packages/domains/*      mcp-hub, executors, datasource, sandbox, ssh, local-fs, codeflow
                        (planned: testing)
packages/runtime        AI SDK v7 loop, steering, compaction, strategies, gateway, credentials,
                        guardrails, workspace, skills, kb, memory, triggers, artifacts
packages/kernel         Zero-dep micro-kernel: 7 core tables (+ mcp_tool_history, schedule_state,
                        FTS5 session_message_fts), recovery, lanes, inbox/outbox, 7 primitives
packages/shared         CanonicalEvent, WS protocol, record contracts, config defaults,
                        8 extension interfaces
```

## Eight First-Class Extension Points (`@nango/shared`)
1. `Executor` — `builtin`, `a2a`, `agui`, `rest`, `cli`, `codeflow` (planned: `acp`)
2. `OrchestrationStrategy` — `react`, `supervisor` and `plan_execute` (DAG waves, no auto re-plan), custom
3. `ToolProvider` — MCP Hub (incl. OpenAPI), Skills, KB, Memory, Schedules, DataSource, Codeflow, Canvas, SSH, Sandbox, Local FS
4. `Trigger` — `ScheduleTrigger` (implemented); planned: `heartbeat`, `file_watch`, `webhook`, `git_ci`
5. `DeliveryChannel` — `desktop` (in-app WS + `/api/notifications`); planned: native desktop, `slack`, `teams`, `email`, `webhook`
6. `OutcomeRenderer` — one registry shared by Canvas, Artifacts, and Codeflow: A2UI v1.0 (`@a2ui/react` + ECharts/Plotly), HTML/MCP Apps sandbox iframe, image, table, code, markdown, slides, codeflow
7. `UIAutomationDriver` (planned) — Playwright library worker pool (default), Midscene, Stagehand
8. `ArtifactStorage` (`local-fs`, optional `s3`/MinIO planned) & `SharePublisher` (`lan-http`, online LAN read-only `/s/<token>`)

`OutcomeRenderer` (#6), `ArtifactStorage` (#8, `local-fs`), and `SharePublisher` (#8, `lan-http`) are implemented for Canvas, Artifacts, and Codeflow; `UIAutomationDriver` (#7) and S3 artifact storage remain planned.
