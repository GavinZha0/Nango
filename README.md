# Nango

Local-first personal AI engineering workbench for software engineers, AI agent builders, data engineers, and QA engineers.

> **Status**: P0 complete (micro-kernel, shared contracts, AI SDK v7 runtime, core docs, and crash-recovery acceptance tests).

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
└── p0-acceptance/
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
