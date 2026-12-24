# Nango

Server-centric personal & equal-rights small-team distributed AI engineering workbench (Linux / Windows / macOS) covering AI solution design, thin CLI/ACP external coding agent bridging, agent/skill/KB/MCP prototyping, 3-tier automated testing, SSH/Docker/K8s ops, multi-datasource DuckDB & Code-Mode analytics, and unified credentials/auth management.

> **Status**: Micro-kernel, shared contracts, AI SDK v7 runtime, core docs, and crash-recovery integration tests ready.

## Workspace Structure

```text
packages/
├── shared/     # Canonical events, record contracts, and 8 extension point interfaces
├── kernel/     # Pure-TS micro-kernel (zero external runtime deps, node:sqlite WAL)
└── runtime/    # Self-controlled AI SDK v7 loop, steering, compaction, strategies
docs/
├── README.md
├── 01-architecture/
├── 02-kernel/
└── adr/
tests/
├── integration/
│   └── kernel/ # Cross-package orchestration & crash-recovery tests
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
