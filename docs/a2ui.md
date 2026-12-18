# A2UI (Generative UI) Architecture

> Audience: Full-stack engineers, frontend developers
> See also: [`outcomes.md`](./outcomes.md), [`artifact.md`](./artifact.md), [`runner-events.md`](./runner-events.md)

Nango supports **A2UI v1.0** (`generative-ui-surface`) via CopilotKit's `render_ui` tool. Rather than embedding large interactive surfaces directly inside chat bubbles, Nango routes completed surfaces to the **Outcomes** panel (`/outcomes`) and supports persisting them as static snapshot **Artifacts** (`type = "a2ui"`).

---

## 1. Design Principles & Boundaries

1. **Chat stays compact**: Chat messages render only a lightweight `A2uiPreviewCard` (`streaming` spinner or one-click link to `/outcomes`). Full surfaces render in `OutcomesPanel` and `ArtifactDetail`.
2. **Independent rendering stack**: `A2uiBlockRenderer` uses CopilotKit's native `standardUI` + `SurfaceView` (backed by `recharts` for `Chart` components and `maplibre-gl` for `Map` components) inside a local `GenerativeUIRuntimeContext`. It has **zero dependency on `EChartsRenderer`** and works outside `CopilotKitProvider` (e.g., `/artifacts/[id]` or when the active agent has `generativeUiEnabled = false`).
3. **Server-side provenance on save**: Saving an A2UI outcome (`genui:<surfaceId>`) reconstructs the surface on the server from persisted `entity_run_event` rows rather than trusting a client-posted payload.
4. **Live vs. Snapshot interaction modes**: Surfaces in `/outcomes` belonging to the currently active chat thread connect to the right panel's live `GenerativeUIRuntime` via `useA2uiLiveBridgeStore`, so `Form` submissions, `Button`/`FollowUp` actions, and user-edited `dataModel` inputs flow directly back to the active chat agent. Historical threads, switched agents, and saved `/artifact/[id]` views automatically fall back to an isolated read-only snapshot runtime (local controls like `Tabs`/`Slider`/`calc` and local workspace functions like `copyToClipboard` still work, while agent-bound actions show a read-only toast). Interactive `Form` input panels are transient chat inputs and cannot be saved as Artifacts.

---

## 2. Configuration & Agent Wiring

- **Admin component allowlist**: `GENERATIVE_UI_COMPONENT_GROUPS` (`src/lib/generative-ui/catalog.ts`) partitions all 68 `standardUI` components into 10 selectable groups (default 2 core display groups: `Layout & Typography` and `Tables, Lists & Charts`, 31 components; interactive inputs are separated into `Interactive Controls` and `Forms & Actions`). `ConfigManagement` saves via `serializeGenerativeUiGroups` into the comma-separated `generative_ui.enabled_components` key and bumps `useWorkspaceStore.genUiConfigVersion` so `RightPanel` hot-reloads `/api/config/generative-ui` and updates `buildGenerativeUiConfig` (`"nango/workspace@1"`, extended with Nango's first-party `KpiCard`, local `copyToClipboard` function, and `NANGO_A2UI_THEME`) in place without remounting `<CopilotKitProvider>`.
- **Per-agent toggle**: `builtin_agent.generative_ui_enabled` (`src/lib/db/schema.ts`, exposed via `BuiltinAgentEditor.tsx` and `/api/builtin-agents`).
- **Dynamic prompt priority guidance**: In `src/lib/runner/dispatch/builtin.ts`, `buildGenerativeUiPriorityBlock` generates the `## UI & Visualization Tool Priority` block from the currently enabled A2UI groups alongside `generate_echarts_config`, `generate_html_page`, `generate_bento_slides`, and in-chat `ask_user_*` tools (e.g., routing charts directly to `generate_echarts_config` when `Tables, Lists & Charts` is disabled).

---

## 3. Runtime Stream, Normalization & Persistence

```text
BuiltInAgent (LLM)
  │  TOOL_CALL_START ("render_ui") + TOOL_CALL_ARGS + TOOL_CALL_END
  ▼
wrapWithRenderUiNormalizer  (src/lib/runner/persisting-agent.ts)
  │  Buffers render_ui args until TOOL_CALL_END;
  │  runs normalizeRenderUiArgsJson() to repair outer-level nesting mistakes
  ▼
CopilotKit GenerativeUIMiddleware
  │  Validates A2UI v1.0 operations against catalog manifest;
  │  emits ACTIVITY_SNAPSHOT / ACTIVITY_DELTA (activityType = "generative-ui-surface")
  │  and TOOL_CALL_RESULT ({ status, applied, rejected })
  ▼
PersistingAgent tee
  ├──► SSE stream to client (A2uiPreviewCard + useA2UiOutcomeTap)
  └──► entity_run_event table (activity_snapshot, activity_delta)
```

- **Why `wrapWithRenderUiNormalizer` exists**: CopilotKit declares `render_ui.operations.items` as `{ type: "object" }`, and some models (e.g. DeepSeek) occasionally emit `components` / `surfaceId` at the outer operation object alongside an empty `updateComponents: { components: [] }`. Because `render_ui` is a middleware tool (`finishReason: "tool-calls"` ends the LLM step without looping `rejected` back to the model), `normalizeRenderUiArgsJson` (`src/lib/generative-ui/surface.ts`) performs narrow, unambiguous structural hoisting before validation. Text messages and all other tool calls pass through unbuffered.

---

## 4. Live Capture & Server Replay

Both paths use the isomorphic helpers in `src/lib/generative-ui/surface.ts` and converge on the same `Outcome` key `genui:<surfaceId>`:

| Path | Source | `outcomeId` | `revision` |
|---|---|---|---|
| **Live tap** (`src/hooks/useA2UiOutcomeTap.ts`, mounted unconditionally inside `ChatViewShellBody`) | Syncs existing `agent.messages` on mount and subscribes via `agent.subscribe({ onMessagesChanged })` on the live per-thread clone for `generative-ui-surface` messages with `status === "ready"` (works for both built-in and backend AG-UI agents) | `genui:<surfaceId>` | `String(surface.operations.length)` |
| **Replay** (`GET /api/threads/[threadId]/outcomes`) | `entity_run_event` rows (`activity_snapshot` + `activity_delta`), folded via `applySurfaceDelta` and `rebuildA2UiOutcome` | `genui:<surfaceId>` | `String(surface.operations.length)` |

- **Multi-turn updates**: By A2UI protocol, `createSurface` establishes a unique `surfaceId` (with deterministic `messageId = genui:<surfaceId>`), and follow-up turns emit `ACTIVITY_DELTA` on the same `messageId` to append `updateComponents` / `updateDataModel`. Upserting by `genui:<surfaceId>` updates the existing Outcome card in place.

---

## 5. Dual-Mode Rendering (`A2uiBlockRenderer`)

`A2uiBlockRenderer` (`src/components/workspace/blocks/A2uiBlock.tsx`) renders `A2uiBlock` in both `OutcomesPanel` (`size="compact"`, `max-h-[420px]`; enlarged `size="large"`, `flex-1 min-h-0 h-full`) and `ArtifactDetail` (`size="large"`, `flex-1 min-h-0 h-full`):

1. **Live mode** (when `a2uiContext` from `OutcomeCard` matches `useA2uiLiveBridgeStore`'s active `{ threadId, agentId }`): subscribes via `useManagerVersion`, idempotently ingests `block.surface` into the live `GenerativeUISurfaceManager`, and wraps `forwardEvent` to auto-open the right chat panel if collapsed and toast on errors/`agent_busy`.
2. **Snapshot mode** (historical threads, switched agents, or `ArtifactDetail` where `a2uiContext` is omitted): resolves the catalog (`extends: [standardUI]`, `functions: NANGO_A2UI_FUNCTIONS`), instantiates an isolated `GenerativeUISurfaceManager` scoped strictly to `block.surface` (decoupled from theme changes so switching light/dark never drops local tab/input state), and mounts local workspace functions (`registerNangoA2UiFunctions` → `copyToClipboard`).
3. Provides `GenerativeUIHostContext.Provider` (with a shadcn-styled dark-safe `NangoNodeFallback`) and `GenerativeUIRuntimeContext.Provider` with `NANGO_A2UI_THEME` (`src/lib/generative-ui/theme.ts`, mapping `--a2ui-*` tokens to Nango's shadcn CSS variables).
4. Renders `<SurfaceView surface={surface} />`.
5. Displays an expandable amber warning banner listing every rejected operation (`#index (server|client): reason`) if `block.surface.rejected` or `surface.clientRejected` is non-empty.

---

## 6. Artifact Persistence & Re-save (`source_revision`)

- **Type & category**: `"a2ui"` is registered in `ARTIFACT_TYPES` and `SEED_CATEGORIES` (`{ name: "A2UI", types: ["a2ui"] }`) in `src/lib/domain/artifact.ts`. `assembleTree` (`src/lib/artifacts/service.ts`) auto-seeds missing system categories for existing users.
- **Interactive form save guard**: `isInteractiveFormSurface` (`src/lib/generative-ui/surface.ts`) inspects the effective reachable component tree from `root`. Outcomes whose active tree contains a `Form` node render the Save button as disabled in `OutcomeCard` and are rejected with `400` in `saveArtifact`. If a subsequent turn updates the same `surfaceId` in place into a display report (no `Form`), saving automatically becomes enabled.
- **Saving (`saveArtifact` → `saveStaticOutcomeArtifact` in `src/lib/artifacts/save-artifact.ts`)**:
  - `POST /api/artifacts/save` delegates `genui:*` outcomes to `saveA2uiArtifact`.
  - Queries `entity_run_event` for `activity_snapshot` / `activity_delta` in the thread, folds with `applySurfaceDelta`, and validates with `parseSurfaceContent`.
  - Inserts a workflow-less artifact (`workflowId: null`, `workflowOutputField: null`, `viewMode: "snapshot"`) storing the folded surface in both `config.surface` and `snapshot`, plus `sourceRevision`.
  - `findExistingArtifactIn` intentionally returns workflow-less rows so re-saves (and lost concurrent insert races) update `config.surface`, `snapshot`, `snapshotAt`, and `sourceRevision` in place instead of colliding with `artifact_source_unique_idx`.
- **Staleness & Re-save UX**:
  - `artifact.source_revision` (`0008_artifact_source_revision.sql`) persists the saved `revision`, and replay backfills `Outcome.savedRevision`.
  - `isOutcomeStale` (`src/store/outcome-store.ts`) returns `true` when `savedArtifactId !== null && savedRevision !== null && savedRevision !== revision`.
  - `OutcomeCard` (`src/components/workspace/OutcomeCard.tsx`) switches the green check to a direct **Re-save** button (no dialog) when stale; `useSaveOutcome` updates the existing artifact and shows `"Artifact updated"`.

---

## 7. Key Files

| File | Responsibility |
|---|---|
| `src/lib/generative-ui/surface.ts` | Isomorphic `applySurfaceDelta`, `parseSurfaceContent`, `extractSurfaceTitle`, `isInteractiveFormSurface`, `normalizeRenderUiArgsJson` |
| `src/lib/generative-ui/catalog.ts` | Standard 68-component list, 10-group partition, config serialization & dynamic priority prompt |
| `src/lib/generative-ui/custom-declarations.ts` | Isomorphic Zod schemas & declarations for first-party custom components (`KpiCard`) |
| `src/components/workspace/a2ui/KpiCard.tsx` | shadcn-styled `KpiCard` renderer & `NANGO_A2UI_COMPONENTS` registry |
| `src/lib/generative-ui/theme.ts` | `NANGO_A2UI_THEME` mapping `--a2ui-*` variables to Nango shadcn CSS tokens |
| `src/lib/generative-ui/functions.ts` | Local workspace A2UI functions (`copyToClipboard`) and dispatcher registration |
| `src/store/a2ui-live-bridge.ts` | Lightweight bridge publishing the active chat `GenerativeUIRuntime` to `/outcomes` |
| `src/lib/copilot/generative-ui.ts` | `buildGenerativeUiConfig` for `CopilotKitProvider` |
| `src/lib/runner/persisting-agent.ts` | `wrapWithRenderUiNormalizer` + `GenerativeUIMiddleware` tee |
| `src/components/right-panels/A2uiPreviewCard.tsx` | Compact inline chat card linking to `/outcomes` |
| `src/hooks/useA2UiOutcomeTap.ts` | Live client capture into `outcomeStore` |
| `src/lib/outcomes/replay-rebuilders.ts` | `rebuildA2UiOutcome` for thread history replay |
| `src/components/workspace/blocks/A2uiBlock.tsx` | Standalone `SurfaceView` + `standardUI` renderer with expandable rejected diagnostics |
| `src/lib/artifacts/save-artifact.ts` | `saveA2uiArtifact` snapshot reconstruction & refresh |
| `src/components/main-panels/ArtifactDetail.tsx` | Renders saved `type === "a2ui"` snapshot artifacts |
| `tests/unit/lib/generative-ui/catalog.test.ts` | Unit tests for 9-group partition, serialization, and priority prompts |
| `tests/unit/lib/generative-ui/surface.test.ts` | Unit tests for delta folding, replay, and arg repair |
