# Canvas, Unified A2UI v1.0, Artifacts & One-Click Sharing

> **Scope**: Thread-scoped **Canvas** panel (replacing V1's Outcomes), self-owned **A2UI v1.0** renderer unifying charts (`EChartWidget`), presentations (`BentoDeck`), and AI-composed dashboards as first-class Artifacts, **MCP Apps** sandboxed iframe host, pluggable `ArtifactStorage` (`local-fs` / `s3`), and read-only `SharePublisher` (`lan-http` / `s3-link`).  
> **Status**: Planned (P3/P4). Only the extension-point interfaces `ArtifactStorage`, `ArtifactMeta`, `SharePublisher`, and `OutcomeRenderer` exist (`packages/shared/src/extensions.ts`); there is no Canvas panel, A2UI renderer, Bento/EChart component, artifacts domain, `/api/artifacts/*` or `/s/<token>` route, or MCP Apps host yet.  
> **Related Specs**: [Data Sources & Code-Mode Workflow](./datasources-and-workflow-dag.md) · [Shared State & Co-Editing](./shared-state-coediting.md) · [MCP Hub](../03-protocols/mcp-hub.md)

---

## 1. Core Model: Canvas + A2UI v1.0 Unification

V2 replaces V1's separate Outcomes, ECharts, Bento, A2UI (CopilotKit), and Dashboard subsystems with **one unified visual architecture**:

1. **Canvas Panel (Extension of Chat)**: Plain-text dialogue stays compact in the right Chat panel (with lightweight clickable preview cards); all rich visual outputs—charts, Bento slide decks, composite dashboards, HTML previews, search cards, and external MCP Apps—render in the dedicated **Canvas** panel.
2. **No Separate Dashboard Subsystem**: A Dashboard is simply a **composite A2UI Surface Artifact** authored with AI assistance—combining references to existing saved Artifacts / Workflows (with global `FilterBar` parameter forwarding and async refresh) alongside freshly generated KPIs, charts, or commentary.
3. **One Self-Owned A2UI v1.0 Catalog (Zero CopilotKit)**: All Nango-generated UI surfaces—including `EChartWidget` and `BentoDeck`—are registered as components in a single self-owned A2UI v1.0 renderer (`packages/ui/src/a2ui/`) styled with Nango's shadcn/ui theme tokens.

```mermaid
flowchart TD
    Agent["Built-in / External Agent"] -->|"render_surface / generate_bento_slides /<br/>edit_bento_slides / nango.chart"| Events["run_event Ledger (SQLite)"]
    MCP["External MCP Server (_meta.ui: ui://)"] --> Events

    Events -->|"WS CanonicalEvent"| Canvas["Canvas Panel (Thread-Scoped)"]
    Canvas --> A2UI["Self-Owned A2UI v1.0 Renderer<br/>(Live / Snapshot Modes)"]
    Canvas --> Apps["MCP Apps Host<br/>(sandbox iframe + CSP + postMessage)"]

    A2UI --> Comp["Unified Component Catalog:<br/>Grid · Card · Tabs · KpiCard · DataTable · FilterBar<br/>EChartWidget · BentoDeck · HtmlSandbox · ImageView · CardList · CodeDiff"]

    Canvas -->|"Click Save / Re-save"| Save["Artifact Service (Server-Side Provenance)"]
    Save --> Storage["ArtifactStorage<br/>local-fs (P3) | S3 / MinIO / R2 / OSS (P4)"]
    Storage --> Share["SharePublisher (Read-Only Static Snapshot)<br/>Offline HTML | lan-http (P3) | s3-link (P4)"]
```

---

## 2. Unified A2UI v1.0 Catalog & Dual Modes

### 2.1 Component Catalog (`packages/ui/src/a2ui/`)
- **Core Layout & Controls (shadcn/ui)**: `Grid`, `Stack`, `Card`, `Tabs`, `Markdown`, `KpiCard`, `DataTable`, `FilterBar`, `Button`, `Form` (also reused inside chat bubbles for persisted `question`/`form` interactions—see [shared-state-coediting.md](./shared-state-coediting.md)).
- **First-Class Custom Components**:
  - **`EChartWidget`**: Binds `optionTemplate` + RFC 6901 JSON Pointer `dataModel` paths (strict separation of data and presentation). Supports zero-flicker data updates on Workflow Refresh and automatic light/dark theme sync.
  - **`BentoDeck`**: 16:9 (`1280×720`) presentation slide deck supporting full-screen playback and V1's proven **two-tool pure-reducer incremental editing**:
    - `generate_bento_slides(outcome_id, title, doc)` initializes a deck;
    - `edit_bento_slides(outcome_id, action: "insert" | "replace" | "delete", target_slide_ids, slides)` mutates only targeted slides via one pure `applySlideEdit(baseDoc, edit)` reducer shared across live Canvas, thread replay, and server-side Artifact save;
    - **Slide ID Immutability Contract**: Explicit non-empty slide IDs are never silently renamed; `replace` strictly preserves the target slide ID.
  - **`ArtifactRef`** *(Composite Dashboards)*: Embeds a saved `artifactId` or live `workflowSlug` inside a `Grid` card, binding its inputs to a parent `FilterBar` so changing a top-level date/region filter asynchronously refreshes every bound card in parallel.
  - **`HtmlSandbox` / `ImageView` / `CardList` / `CodeDiff`**: Sandboxed HTML documents, images/screenshots, search/KB citation cards, and future ACP file diffs.

### 2.2 Live vs. Snapshot Rendering Modes
| Mode | Where Active | Behavior |
|---|---|---|
| **`live`** | Active chat session in Canvas | `FilterBar` changes trigger Workflow Refresh; `Button` / `Form` `userAction` events flow to the active agent or resolve pending `interaction`s. |
| **`snapshot`** | Historical sessions, saved `/artifacts/:id`, offline exports, shared links | Isolated read-only runtime. Local controls (`Tabs`, search/sort, `copyToClipboard`, slide navigation) keep working; agent-bound actions are disabled. Interactive `Form`-only surfaces cannot be saved as Artifacts. |

---

## 3. External Tool UI: MCP Apps Host (`io.modelcontextprotocol/ui`)

When an MCP tool declares `_meta.ui.resourceUri` (`ui://...`) and optional `_meta.ui.csp`:
1. Canvas fetches the `ui://` resource through `McpHubToolProvider` and renders it inside an isolated `<iframe sandbox="allow-scripts">` with strict CSP headers injected.
2. Host communicates via JSON-RPC over `window.postMessage`:
   - **Host → iframe**: `ui/initialize` (theme, viewport size), `tool-input`, `tool-result`.
   - **iframe → Host**: `ui/update-model-context` (appends structured read-only observation to session context) and `tools/call`.
3. **Security Invariant**: Every `tools/call` originating from an MCP App iframe **must route back through `SecurityGateway`** (enforcing capability grants, Path Jail, and binary `requiresApproval` HITL)—an iframe can never execute tools silently.

---

## 4. Artifact Persistence & `ArtifactStorage` Extension Point

### 4.1 Server-Side Provenance & Incremental Re-Save
- Clicking **Save** on a Canvas item calls `POST /api/artifacts/save` with the `sessionId` and `surfaceId` (never trusting raw client-posted JSON; enforces `assertSessionOwner`).
- **Private Canvas vs. Shared Artifacts**: Thread-scoped **Canvas** views follow `session.user_id` (private to the active user). Saved **Artifacts** are equal-rights shared team assets (zero RBAC/visibility filters); `artifact_index` records `created_by` for attribution only.
- The daemon reconstructs the authoritative surface from persisted `run_event` rows (folding A2UI deltas / `applySlideEdit` / workflow `RunResult`), persists it to `ArtifactStorage`, and records `sourceRevision` + optional `workflowSlug` in a lightweight SQLite `artifact_index` table.
- If subsequent turns update the same `surfaceId` in place, Canvas detects `currentRevision !== savedRevision` and switches the button to **Re-save**, updating the existing Artifact in place.
- For workflow-backed Artifacts, **Refresh** updates live preview only; **Save Snapshot** explicitly commits the previewed `RunResult` + `inputs` (see [datasources-and-workflow-dag.md](./datasources-and-workflow-dag.md)).

### 4.2 Pluggable `ArtifactStorage` (interface in `@nango/shared`)
- **`LocalFsArtifactStorage` (P3 Default)**: Stores artifact bundles under `~/Nango/space/artifacts/<YYYY-MM>/<slug>/` (`manifest.json`, `surface.json`, `snapshot.json`, optional assets). Human-readable; Git sync optional.
- **`S3CompatibleArtifactStore` (P4)**: Supports AWS S3, MinIO, Cloudflare R2, and Aliyun OSS via `AuthResolver` (`serviceType: "storage"`, `aws_sigv4`). Uses local-first writes for instant UI response plus transactional `outbox` background sync to object storage.

---

## 5. Offline Export & One-Click Read-Only Sharing (`SharePublisher`)

All sharing produces **self-contained static read-only snapshots**—external viewers can **never** reach `/api/*`, trigger LLMs, or query source databases.

1. **Offline Single-File HTML Export (P3)**: Bundles the frozen A2UI `snapshot` JSON (including ECharts data or Bento slides) with a minimal standalone viewer into `~/Nango/space/exports/<slug>.html` for offline double-click viewing.
2. **LAN / Intranet Read-Only Share (`lan-http`, P3)**:
   - Publishes an unguessable token route `GET http://<lan-ip>:<port>/s/<token>` on `RuntimeGateway` (exempt from control-plane auth, strictly serving only the static HTML/JSON snapshot bundle, with optional expiration, passphrase check, and instant revoke). On an always-on Linux team server, `lan-http` provides durable internal team links with zero laptop-sleep downtime.
3. **One-Click Web Share (`s3-link`, P4)**:
   - Uploads the self-contained static snapshot bundle to S3/MinIO/R2/OSS and returns a shareable URL (public or presigned, with expiration, optional passphrase, and one-click revoke). Accessible even when the user's laptop is asleep or offline.

---

## 6. Implementation & Verification Checklist (P3 / P4)

### First Delivery: Saved Artifacts

Keep V1's distinction: **showing** a result in chat or Canvas is not **saving** it. A saved artifact has stable content, provenance (session, task, run, user, source tool/workflow) and metadata, independent of chat history or a mutable analytics slot. Blobs are storage, not the catalog: the catalog is a small runtime-owned index (`id`, owner, kind, ref, title, provenance, created_at). Tools return an `artifactRef`; re-saving creates a new version rather than mutating the old one.

- **Acceptance**: save a result, delete the originating session, and reopen the artifact from another client with identical content and provenance; a live view that changes later does not alter the saved snapshot.

### Phase 3 (Core Canvas, A2UI, Local Artifacts & LAN Share)
1. Build self-owned A2UI v1.0 renderer & catalog (`packages/ui/src/a2ui/`) including `EChartWidget`, `BentoDeck` (`applySlideEdit` pure reducer), `ArtifactRef`, `HtmlSandbox`, and `Live`/`Snapshot` modes.
2. Build **Canvas** panel (`packages/ui/src/components/CanvasPanel.tsx`) with thread hydration from `run_event`, live updates, Save / Re-save, and **MCP Apps** sandboxed iframe host.
3. Implement `packages/domains/artifacts/` (`LocalFsArtifactStorage`, `artifact_index` table, server-side provenance save, offline HTML exporter, and `lan-http` `/s/<token>` read-only share route).

### Phase 4 (Cloud Object Storage & Web Share)
4. Implement `S3CompatibleArtifactStore` (local-first + `outbox` sync) and `s3-link` `SharePublisher`.

### Verification Gate
- **A2UI & Bento tests**: `applySlideEdit` preserves slide IDs across `insert`/`replace`/`delete` with identical output in live store, replay, and server save; `EChartWidget` updates data without losing theme or options; interactive `Form`-only surfaces cannot be saved.
- **Composite Dashboard test**: AI composes an A2UI surface referencing 2 saved workflow Artifacts + 1 `FilterBar`; changing the filter refreshes both cards asynchronously and explicit Save Snapshot freezes the exact preview.
- **MCP Apps Security test**: `tools/call` from a sandboxed iframe routes through `SecurityGateway` and suspends for approval when `requiresApproval: true`.
- **Share Isolation test**: Accessing `/s/<token>` renders the frozen snapshot cleanly, rejects revoked/expired tokens, and cannot access any `/api/*` control-plane route.
