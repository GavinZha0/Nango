# ADR-0003: Replace CopilotKit with `useNangoChat` + WebSocket `client_tool` RPC

> **Status note (2026-12-28)**: Implemented — `useNangoChat` and `client_tool` co-editing (`propose_page_edit` / `discard_page_edit`) ship in `packages/ui`; the A2UI renderer is not yet built.
>
> **Amendment (2026-12-31)**: The self-owned A2UI renderer is superseded: Nango uses the official `@a2ui/react` renderer (pinned exact version) plus a Nango custom catalog (`Chart` = ECharts, `PlotlyChart` = Plotly, `DataTable`, `KpiCard`, `Markdown`). CopilotKit stays removed. See [canvas-artifacts-sharing.md](../04-features/canvas-artifacts-sharing.md).

- **Status**: Accepted (Implementation scheduled for P1)
- **Date**: 2026-12-20

## Context
CopilotKit coupled the agent loop, provider remounts, and A2UI rendering to an external upgrade cadence (`v1.x → v2.x` TanStack AI breakages), while 90% of Nango's Shared State logic (editor stack, debounced snapshots, Zod `.strict()` validation, real diff preview, amber Save write barrier) was already pure React/Zustand code.

## Decision
Drop CopilotKit completely. In P1, build:
- `useNangoChat`: thin WebSocket client subscribing directly to `CanonicalEvent` frames.
- Bidirectional co-editing over WebSocket using `workspaceContext` (read-only snapshot) + `client_tool.request` / `client_tool.result` RPC (`propose_page_edit`, `discard_page_edit`).
- Self-owned standard A2UI v1.0 renderer wrapping shadcn/ui + `EChartWidget`.

## Consequences
- Zero upstream black-box lock-in or provider remount quirks.
- Full control over Streaming, Steering, HITL approval cards, and theme tokens.
