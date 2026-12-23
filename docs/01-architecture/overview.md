# Architecture Overview

Local-first desktop and equal-rights small-team distributed workbench (5–20 trusted members, zero RBAC/visibility, `session.user_id` isolation, Git-synced `~/NangoSpace/` assets) built around a small pure-TS micro-kernel with strict one-way dependencies.

```text
apps/desktop (P1)       Electron shell: tray, OS notifications, Keychain, daemon lifecycle
packages/ui (P1)        React 19 + Vite + Zustand + WS client + Server Switcher (Local <-> Team)
packages/domains/* (P2) mcp-hub, executors, workflow, datasource, sandbox, ssh, skills-kb, testing, artifacts
packages/runtime (P0)   AI SDK v7 loop, steering, compaction, orchestration strategies, user-scoped gateway
packages/kernel (P0)    Zero-dep micro-kernel: 7 tables (session.user_id), recovery, lanes, inbox/outbox, 7 primitives
packages/shared (P0)    CanonicalEvent, record contracts, DeploymentMode, 8 extension interfaces
```

## Eight First-Class Extension Points (`@nango/shared`)
1. `Executor` — `builtin`, `agui`, `rest`, `cli`, `acp`, `a2a`, `workflow`
2. `OrchestrationStrategy` — `react`, `plan_execute`, `router`, `supervisor`, custom
3. `ToolProvider` — MCP Hub (2026-07-28), Skills, KB, DataSource, SSH, Sandbox, Local FS
4. `Trigger` — `cron`, `heartbeat`, `file_watch`, `webhook`, `git_ci`
5. `DeliveryChannel` — `desktop` (v1), `slack`, `teams`, `email`, `webhook`
6. `OutcomeRenderer` — A2UI v1.0, ECharts, MCP Apps iframe, Bento, Diff/Terminal
7. `UIAutomationDriver` — Playwright MCP (default), Chrome DevTools MCP, Stagehand
8. `ArtifactStorage` & `SharePublisher` — `local-fs`, `s3`/MinIO, `lan-http`, `s3-link`
