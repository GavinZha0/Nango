# Nango

Server-centric personal & equal-rights small-team distributed AI engineering workbench (Linux / Windows / macOS) covering AI solution design, thin CLI/ACP external coding agent bridging, agent/skill/KB/MCP prototyping, 3-tier automated testing, SSH/Docker/K8s ops, multi-datasource DuckDB & Code-Mode analytics, and unified credentials/auth management.

> **Status**: Micro-kernel, shared contracts, AI SDK v7 runtime, core docs, and crash-recovery integration tests ready.

## Workspace Structure

```text
packages/
├── shared/     # Canonical events, record contracts, config defaults, and 8 extension points
├── kernel/     # Pure-TS micro-kernel (zero external runtime deps, node:sqlite WAL)
├── domains/    # Domain adapters: mcp-hub, executors (A2A/AG-UI/REST/CLI/ACP), local-fs, ssh, sandbox, datasource
├── runtime/    # Self-controlled AI SDK v7 loop, ToolInvoker, strategies, gateway, triggers, auth
└── ui/         # Thin React 19 + Vite + Tailwind CSS 4 workbench UI
docs/
├── README.md
├── 01-architecture/
├── 02-kernel/
├── 03-protocols/
├── 04-features/
└── adr/
tests/
├── integration/
│   └── kernel/ # Cross-package orchestration & SIGKILL crash-recovery tests
├── e2e/        # Playwright UI end-to-end tests
└── smoke/      # Optional real-LLM smoke tests
```

## Quick Start

```bash
pnpm install
pnpm typecheck
pnpm test
```

Optional real-LLM smoke test:

```bash
NANGO_LLM_API_KEY=... NANGO_LLM_BASE_URL=... NANGO_LLM_MODEL=... pnpm smoke:llm
```

See [docs/README.md](./docs/README.md) for architecture and kernel contracts.
