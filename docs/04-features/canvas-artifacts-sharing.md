# Canvas, A2UI v1.0, MCP Apps & Artifacts

> **Scope**: Session-scoped **Canvas** panel (replacing V1's Outcomes), chat-vs-Canvas placement rules, one shared renderer registry for Canvas and Artifacts, the official A2UI v1.0 React renderer with a Nango custom catalog (`Chart` = ECharts, `PlotlyChart` = Plotly), sandboxed HTML and **MCP Apps** hosting, file-first snapshot **Artifacts** with a SQLite index, and later read-only export/sharing.  
> **Status**: Planned. Only the extension-point interfaces `OutcomeRenderer`, `ArtifactStorage`, `ArtifactMeta`, and `SharePublisher` exist (`packages/shared/src/extensions.ts`). There is no Canvas panel, A2UI renderer, chart component, sandbox origin, artifacts domain, `/api/artifacts/*` route, or MCP Apps host yet. Chat already renders Markdown (Streamdown) with compact tables and follow-up `SuggestionChips`; Mermaid is not wired yet.  
> **Related Specs**: [Data Sources & Codeflow](./datasources-and-codeflow.md) · [Shared State & Co-Editing](./shared-state-coediting.md) · [MCP Hub](../03-protocols/mcp-hub.md) · [Local Tools & Sandbox](./local-tools-ssh-sandbox.md)

---

## 1. Decisions

| Topic | Decision |
|---|---|
| Naming | V1 "Outcomes" becomes **Canvas**: a second output panel next to Chat. |
| Layout | 2×2 equal cards; maximize fills the panel with **no side list** (prev/next instead). |
| Persistence | **Snapshots only.** Saving never reconstructs a workflow from chat history. Refreshable data views are **codeflows** authored by chatting with an agent ([datasources-and-codeflow.md](./datasources-and-codeflow.md)). |
| Content kinds | `a2ui` (primary), `html`, `image`, `table`, `code`, `slides`, `mcp-app`, and `codeflow` (a codeflow draft with Result / Code / Steps tabs). |
| A2UI renderer | Official **`@a2ui/react`** (pinned exact version, spec v1.0) + Nango custom catalog. No self-owned protocol renderer, no CopilotKit. |
| Charts | **ECharts** (`Chart`) for business charts, topology, and geo maps; **Plotly** (`PlotlyChart`) for scientific/ML charts produced in the sandbox. Both are A2UI custom components. |
| Engine sharing | Canvas, the Artifact viewer, chat preview cards, and exports use **one renderer registry** and one payload format. |
| Placement | Only explicit `render_*` calls create Canvas items (MCP Apps excepted); raw tool outputs stay in chat tool cards. Mermaid and follow-ups stay in chat (see §3). |
| Tools | `render_*` creates or replaces (optional `itemId`); `edit_html` / `edit_slides` patch large text incrementally (see §4). |
| Sandbox output | One contract for Pyodide and OpenSandbox: typed output refs (`image`, `plotly`, `table`) shown via `render_*`; Pyodide is a fixed standard kit incl. vendored `plotly`/`seaborn` (see §6.3–6.4). |
| Dashboards | No separate dashboard subsystem. |
| Table threshold | LLM-written Markdown tables are limited to **≤ 10 rows and ≤ 6 columns**; larger tabular output goes to Canvas. |
| Interaction | Phase 1: Canvas is display + local interaction; blocking A2UI forms render in chat via persisted `interaction`. Phase 2: Canvas `action` → agent. |
| Artifact storage | Files under `~/Nango/space/artifacts/` are the source of truth; SQLite `artifact` / `artifact_version` tables are a rebuildable index. |
| MCP Apps | Parallel Canvas kind to A2UI, enabled per **MCP server** ("Interactive UI"), not per agent. |
| A2UI toggle | Per **agent** (`a2ui`), because it mounts tools and catalog prompt tokens. |

---

## 2. Canvas Panel

- **Scope**: Canvas items belong to the session (`session.user_id`); they are private views, hydrated by folding the session's `run_event` rows on load (no separate store or table).
- **Grid**: 2×2 equal cards, ordered by creation; more than four items scroll vertically. A new item auto-scrolls into view and briefly highlights. The panel opens automatically on the first item of a session.
- **In-place updates**: An item updated later (same `itemId`, e.g. the same A2UI `surfaceId` or slide deck) re-renders in its existing card and bumps `revision`; it never adds a duplicate card.
- **Maximize**: Fills the panel; header shows title, `‹ n/N ›` navigation, Save/Re-save, and close. Keyboard: `←`/`→` switch items, `Esc` returns to the grid.
- **Chat reference cards**: At the producing tool call, chat shows a compact card (kind icon, title, short summary such as `orders_q3 · 12,430 rows × 8 cols`) that focuses the item in Canvas.

---

## 3. Placement Rules (Chat vs. Canvas)

Principle: Markdown written by the model stays in chat; raw tool outputs (including sandbox outputs) stay in their chat tool cards; **only explicit `render_*` tool calls create Canvas items**; anything the user must answer to unblock the agent stays in chat. The single protocol-driven exception is MCP Apps, whose server-declared UI renders in Canvas.

| Content | Placement | Notes |
|---|---|---|
| Prose, short code blocks | Chat | Inline code that explains an answer stays in the message. |
| Code deliverables | Canvas `code` | Code the agent produces as a result (scripts, queries, configs) is shown with `render_code`; writing it to the workspace is a separate `write_file`. |
| Codeflow drafts | Canvas `codeflow` | Created by `create_codeflow`; Result / Code / Steps tabs keep the code and its latest run together. |
| LLM-written Markdown tables | Chat | Allowed up to 10 rows × 6 columns (prompt rule). Existing compact table keeps scroll, fullscreen, and copy/CSV export. |
| Raw tool outputs (`extract_dataset_by_sql`, `run_skill_sql_on_db`, `run_code` outputs, MCP results) | Chat tool card | Exploration and intermediate results are common, so they never reach Canvas on their own. The tool card shows the bounded preview (and sandbox image thumbnails). |
| Deliverable tables | Canvas `table` | The agent calls `render_table` with inline rows or a `datasetRef` (the daemon reads up to 300 rows; LLM sees only `PreviewData`, see [datasources](./datasources-and-codeflow.md)). Canvas tables are meant for small aggregated results. |
| Larger tabular answers | Canvas | Prompt rule: more than 10 rows or 6 columns → `render_table` or A2UI `DataTable`, not Markdown. |
| Mermaid | Chat | Render with `@streamdown/mermaid` (`securityLevel: "strict"`), plus fullscreen. |
| Follow-up suggestions | Chat | Existing `ui.suggestions` → `SuggestionChips`. |
| HITL approval, questions, forms | Chat | Persisted `interaction`; A2UI forms use the same renderer (see §5.5–5.6). |
| A2UI surfaces, charts, KPIs | Canvas | |
| HTML pages | Canvas | Sandboxed (§7). |
| Slides | Canvas | |
| Images | Canvas via `render_image` for deliverables; screenshots and other intermediate images stay in the tool card (click to enlarge). | |
| MCP App tool results | Canvas | Protocol-driven exception; chat shows the reference card. |

**Pin to Canvas** for Markdown tables and Mermaid is deferred (it needs a user-originated session event and Mermaid is not wired yet); S1 has no chat-to-Canvas action.

---

## 4. Canvas Item Model & Tools

```ts
interface CanvasItem {
  id: string;                 // stable: A2UI surfaceId, deck id, or toolCallId
  kind: "a2ui" | "html" | "image" | "table" | "code" | "slides" | "mcp-app" | "codeflow";
  title: string;
  revision: number;           // increments on each in-place update
  payload?: unknown;          // kind-specific, identical to the Artifact snapshot payload
  blobRef?: string;           // large payloads (BlobStore) or datasetRef for tables
  provenance: { sessionId: string; taskId: string; runId: string; toolCallId?: string };
}
```

### 4.1 Canvas tools
| Tool | Creates | Input |
|---|---|---|
| `render_ui` | `a2ui` | A2UI v1.0 messages (`createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`) |
| `render_chart` | `a2ui` (single `Chart` or `PlotlyChart` surface) | An ECharts `option`, a Plotly `figure`, or a sandbox output `ref` |
| `render_table` | `table` | Inline rows, a `datasetRef`, or a sandbox output `ref` (≤ 300 rows / 1 MB) |
| `render_image` | `image` | A BlobStore/sandbox output `ref` or workspace file path (no remote URLs) |
| `render_html` | `html` | A full HTML document |
| `render_code` | `code` | `{ language, code, filename? }` |
| `render_slides` | `slides` | Slide deck document (later slice) |

Other sources: MCP tools with `_meta.ui.resourceUri` (§7.2), and the codeflow tools, which create and update `codeflow` items (§5.4).

### 4.2 Updating items
- **Replace**: every `render_*` accepts an optional `itemId`. Passing an existing id replaces that item's content in place (same card, `revision + 1`); omitting it creates a new item. This covers charts, tables, and images, whose payloads are small or ref-based.
- **Tables have no `edit_table`**: deliverable tables are derived data, so row/column changes are recomputed at the source (SQL, pandas) and re-shown with `render_table(itemId, datasetRef)`; the model never resends rows. Column hide/reorder, sort, and filter are viewer-local state in `DataTable`, not data edits. A patch tool (`edit_table` with add/delete rows and columns on inline tables) is reconsidered only if a hand-curated table use case appears.
- **Incremental A2UI**: `render_ui` updates natively by sending `updateComponents` / `updateDataModel` for an existing `surfaceId`.
- **Code** items are replaced with `render_code(itemId, …)`; code that evolves through many edits belongs in a file or a codeflow draft, so there is no `edit_code`.
- **Incremental text edits**: large text payloads get an `edit_*` tool so the model does not resend the whole document:
  - `edit_html(itemId, edits[])`: each edit is `{ find, replace }`, where `find` must match exactly once (the Vercel `editDocument` pattern). Failed matches return a structured error and leave the item unchanged.
  - `edit_slides(itemId, action, targetSlideIds, slides)`: V1's pure `applySlideEdit` reducer (`insert` / `replace` / `delete`) and slide-ID immutability contract.
- Naming rule: `render_*` creates or replaces; `edit_*` patches incrementally. Both always produce a new revision through the same `run_event` fold.

### 4.3 Agent toggle
Agent frontmatter `a2ui: true` mounts `render_ui`, the A2UI form variant of `ask`, and the A2UI catalog prompt block (only when enabled, to save tokens). `render_chart`, `render_table`, `render_image`, `render_html`, `render_code`, and `edit_html` are lightweight and mounted by default; `render_chart` still renders through the A2UI renderer internally.

---

## 5. Unified Renderer Registry

One registry in `packages/ui` implements `OutcomeRenderer` per `kind` and is used by Canvas cards, maximized view, the Artifact viewer, chat preview thumbnails, and offline export.

- **Surfaces**: `card` (compact), `maximized`, `viewer`, `thumbnail`.
- **Modes**: `live` (active session; updates stream in) and `snapshot` (saved Artifacts, history, exports; agent-bound actions disabled, local controls such as tabs/sort/copy/slide navigation still work).
- **Lazy loading**: ECharts, Plotly, and the A2UI renderer load on first use.

### 5.1 A2UI v1.0
- **Renderer**: `@a2ui/react`, pinned to an exact version (pre-1.0 package; breaking changes expected). Wrapped in a thin `A2uiView`; upgrades are guarded by contract tests over recorded v1.0 message fixtures.
- **Spec terms**: Use v1.0 names only (`createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`, `action`; JSON Pointer bindings `{"@path": "/..."}`). Do not use v0.8 names (`surfaceUpdate`, `dataModelUpdate`, `beginRendering`, `userAction`).
- **Catalogs**: The official basic catalog (Row, Column, List, Card, Tabs, Modal, Divider, Text, Image, Icon, Video, AudioPlayer, Button, TextField, CheckBox, ChoicePicker, Slider, DateTimeInput) has **no chart or table**. Nango registers a custom catalog: `Chart` (ECharts), `PlotlyChart`, `DataTable`, `KpiCard`, `Markdown`. Components are styled with Nango theme tokens.
- **Validation**: Messages are validated server-side (Zod) before persisting; unknown components, oversize payloads (default 1 MB per surface), and excessive depth/count are rejected with a structured tool error so the model can correct itself.

### 5.2 DataTable
Canvas tables are typically **small aggregated results** (summaries, top-N, grouped metrics), not raw data dumps, so `DataTable` is deliberately simple. One component renders both the `table` kind (`render_table`) and the A2UI `DataTable` catalog component, in Canvas, the Artifact viewer, and snapshots.
- **No table library, no duplicate**: the chat `CompactMarkdownTable` (`packages/ui/src/components/ai-elements/message.tsx`) is extracted into one shared table shell (styles, sticky header, toolbar with copy/CSV/fullscreen). The chat Markdown table and `DataTable` both use that shell; `DataTable` only adds typed column formatting, click-to-sort, and the `truncated` badge. No virtualization, no server-side paging, no cell editing. If column filtering, grouping, or resizing is ever needed, adopt TanStack Table inside the shell without changing the item payload.
- **Size cap**: at most **300 rows / 1 MB** per table, whether inline rows or a `datasetRef`. For a `datasetRef` the daemon reads the first 300 rows once when the item is created and records `truncated: true` with the total row count when capped. Raw data exploration belongs in the data tools and SQL, not in Canvas.
- **Features**: typed column formatting (number, date, percent), sticky header, click-to-sort, copy and CSV export, row count with an explicit `truncated` badge.

### 5.3 Code
- **No duplicate**: the chat `CompactCodeBlock` (`packages/ui/src/components/ai-elements/message.tsx`, Streamdown highlighting, copy/download) is extracted into one shared code view used by chat code blocks, the `code` kind, and the Code tab of `codeflow` items.
- Read-only with syntax highlighting, line numbers, copy, and download; no in-place editing (edits go through the agent or the file editor).
- Size cap: 256 KB per item.

### 5.4 Codeflow items
A `codeflow` item is a codeflow **draft** (see [datasources-and-codeflow.md](./datasources-and-codeflow.md)). It is created by `create_codeflow`, updated by `patch_codeflow` and `run_codeflow`, and folded from `run_event` like any other item.
- Tabs: **Result** (the `meta.inputs` filter bar + the view rendered by the A2UI renderer), **Code** (the shared code view), **Steps** (the step list of the latest run).
- Actions: **Run**, **Save to Codeflows** (publishes the draft as a shared file; agents cannot do this), **Save result as Artifact** (snapshot of the latest result; it does not save the draft).
- The Codeflow page reuses this renderer for published codeflows.

### 5.5 Interaction Phases
1. **Phase 1**: Canvas A2UI is display + local interaction. Blocking forms use `ask(kind: "form")` with an A2UI payload, rendered in chat by the same `A2uiView`; submitting maps the A2UI `action` to `interaction.resolve` so the agent resumes in place and the form survives refresh/restart (see [shared-state-coediting.md](./shared-state-coediting.md)).
2. **Phase 2**: Canvas `action` events start a new agent turn. Payloads are wrapped as untrusted data (same fence as inbox), debounced, and rejected when the session has an active run unless queued.

### 5.6 Form surfaces
Form-only surfaces are inputs, not outputs: they stay in chat and cannot be saved as Artifacts.

---

## 6. Charts: ECharts + Plotly

| Need | Engine |
|---|---|
| Business charts, KPIs, large point counts | ECharts `Chart` |
| Topology / network graphs | ECharts `graph` series (force/circular layouts). Large editable topologies may later get a dedicated component (e.g. G6/Cytoscape). |
| Geo maps | ECharts `geo` / `map` with **bundled GeoJSON** (offline; e.g. world, China provinces). No runtime map downloads. |
| Scientific / ML (error bars, box/violin, 2D histograms, contours, density, 3D, parallel coordinates) | Plotly `PlotlyChart` |

### 6.1 `Chart` (ECharts)
- Props: `option` (JSON) and optional `dataset` bound via `{"@path"}` and injected as `option.dataset.source`.
- **Security**: JSON only (no function strings); tooltips forced to `renderMode: "richText"` or string fields sanitized; maps limited to registered bundled names; no remote image/URL loading.
- Light/dark theme follows the app.

### 6.2 `PlotlyChart` (Plotly)
- Props: `figure` = `{ data, layout }` as produced by Python `fig.to_plotly_json()` / `fig.to_json()`.
- Uses `plotly.js-dist-min`, lazy-loaded; `config` is host-controlled (`displaylogo: false`, no editing, no cloud links); topojson served locally (`topojsonURL`), never from a CDN.

### 6.3 Sandbox output
Verified with Pyodide 314.0.8 in Node: `plotly` 7.3.0 and `seaborn` 0.13.2 are **not** in Pyodide's prebuilt package set, but both are pure-Python wheels whose dependencies are (`narwhals`, `packaging`; `numpy`, `pandas`, `matplotlib`). Installed offline from local wheel files with `micropip.install("emfs:/...whl", deps=False)` in about 0.3 s, `plotly.express` box, violin, 2D histogram (`density_heatmap`), density contour, error-bar, and 3D scatter figures serialize with `to_json()` (7–28 KB for 500 points). seaborn plots render under the `Agg` backend to PNG/SVG. `altair` 6.0.0 ships with Pyodide.

- **Packaging**: the Pyodide standard kit (§6.4) gains `plotly` and `seaborn` as **vendored wheels**. The runtime manager downloads them once from PyPI with a pinned version and SHA-256 (same verified cache as the Pyodide core) and installs them from MEMFS on demand. The sandbox stays network-free at execution time.

**One output contract for both sandbox backends.** Sandbox code never places anything in Canvas. It produces typed **outputs** that `run_code` returns as opaque refs; the agent decides what to show with `render_*`:

| Output kind | Produced by | Shown with |
|---|---|---|
| `image` | matplotlib / seaborn / pandas `.plot` figures (auto-captured), `nango.emit_image(fig_or_path)` for PIL images or image files | `render_image(ref)` |
| `plotly` | `nango.emit_chart(fig)` with a Plotly figure (or an ECharts option dict → `echarts`) | `render_chart(ref)` |
| `table` | `nango.emit_table(df)` (written to Parquet, promoted to a dataset ref) | `render_table(ref)` |

- **Capture**: the preamble forces the `Agg` backend and replaces `plt.show()` with a capture; after the script ends the host collects every open figure (Jupyter-inline style), so plain plotting code needs no Nango-specific calls. Figures are saved as **lossless WebP** (144 dpi, `bbox_inches="tight"`, `pil_kwargs={"lossless": True, "method": 6}`); verified to work in Pyodide's Pillow. `nango.emit_image` accepts PNG, JPEG, WebP, GIF, and SVG files as-is; SVG is only ever rendered via `<img>`, never inline.
- **Transport**: outputs are written to the run's output staging dir and promoted by the host to BlobStore (images, figures) or a dataset (tables), so they are not limited by the 64 KB `emit` values budget. Refs are scoped to the session; `render_*` rejects refs from other sessions or users.
- **Model view**: the `run_code` result lists only `{ ref, kind, title, size }` (plus figure trace types or table shape) so figure JSON and pixels never enter LLM context; the chat tool card shows image thumbnails.
- **Prompting**: agents use `plotly.express` (a seaborn-like API on pandas) when an interactive scientific chart is wanted, and matplotlib/seaborn when a static figure is enough.
- **Format choice** (measured, 144 dpi, Matplotlib 3.10 / Pillow): lossless WebP is pixel-exact and 3–5× smaller than default PNG for typical charts; lossy WebP blurs text and gains little; SVG grows with element count and is not a size win.

  | Figure | PNG | WebP lossless | WebP q80 | SVG |
  |---|---|---|---|---|
  | Bar chart | 13 KB | 3 KB | 5 KB | 17 KB |
  | seaborn box plot (500 pts) | 15 KB | 4 KB | 6 KB | 22 KB |
  | Heatmap 30×30 | 29 KB | 11 KB | 28 KB | 184 KB |
  | Scatter 5000 pts | 161 KB | 71 KB | 48 KB | 732 KB |
- **No matplotlib→Plotly conversion**: `plotly.tools.mpl_to_plotly` runs but is lossy (for example it drops seaborn box-plot paths), so static plots stay images.

### 6.4 Sandbox tiers
The two backends share the output contract above but are deliberately **not** identical in package breadth:
- **Pyodide (`wasm`, default)**: an offline fixed **standard data-analysis kit**: Pyodide prebuilt packages (`numpy`, `pandas`, `pyarrow`, `polars`, `duckdb`, `scipy`, `scikit-learn`, `statsmodels`, `matplotlib`, `networkx`, ...) plus vendored `plotly` and `seaborn`. No arbitrary `pip install`.
- **OpenSandbox (container, optional)**: arbitrary packages and native dependencies, other languages, long-running jobs, and team-server resource isolation. Agents are steered there when code needs anything outside the standard kit.

---

## 7. HTML & MCP Apps

### 7.1 Sandbox origin
MCP Apps requires the sandbox proxy to run on a **different origin** from the host page. The daemon therefore serves a static-only sandbox origin (default: a second port next to the runtime, e.g. `127.0.0.1:9311`; configurable for team servers). It serves only the sandbox proxy page, never `/api/*`, and the API rejects that origin (CORS, cookies, WS).

Both `html` and `mcp-app` render through this proxy:
- Outer proxy iframe: `sandbox="allow-scripts allow-same-origin"` on the sandbox origin.
- Inner content iframe: CSP from defaults or declared domains; `html` items get `connect-src 'none'` and no external resources by default.

### 7.2 MCP Apps (`io.modelcontextprotocol/ui`, SEP-1865)
- **Relationship to A2UI**: both are Canvas kinds, with different trust models. A2UI is model-authored declarative JSON rendered by native trusted components; MCP Apps are server-authored HTML (`ui://` resources, `text/html;profile=mcp-app`) executed in the sandbox.
- **Enablement**: per MCP server, `interactiveUi` ("Interactive UI") in `mcp.json`, default `true`. When `false`, Nango does not advertise the extension during `initialize`, so the server falls back to text results. There is **no agent-level switch**: connections are pooled per server (and per user for personal credentials), so capability negotiation cannot vary by agent.
- **Discovery**: tools with `_meta.ui.resourceUri` link to a `ui://` resource fetched with `resources/read`; Nango may prefetch it and logs the declared CSP for audit. Tools whose `visibility` excludes `"model"` are hidden from agents.
- **Bridge**: JSON-RPC over `postMessage` via the proxy (`ui/initialize`, tool input/result notifications, theme/host context). View-originated `tools/call` is proxied by the gateway to the **same** server connection only, only for tools whose `visibility` includes `"app"`, and passes through `ToolInvoker` policy/approval and audit like model-originated calls.
- **Snapshots**: a saved MCP App Artifact stores the resource HTML, CSP metadata, and the tool input/result; it replays in snapshot mode with `tools/call` disabled.

---

## 8. Artifacts

### 8.1 Save
- **Save** calls `POST /api/artifacts/save` with `{ sessionId, itemId, revision, folder, title }`. The daemon enforces session ownership, folds the item at that revision from `run_event`, and writes the snapshot. Client-posted payloads are never trusted.
- Showing is not saving. A Canvas card shows **Saved** once saved; if the item's revision later advances, the button becomes **Re-save**, which appends a new version.
- **Tables** are saved as the same ≤ 300-row / 1 MB copy the item renders, keeping the explicit `truncated` flag.
- Artifacts are equal-rights shared team assets; `created_by` is attribution only.

### 8.2 Storage (files are the source of truth)
```
~/Nango/space/artifacts/<folder>/<slug>/
  manifest.json        # id, kind, title, spec/catalog versions, provenance, created_by, versions[]
  versions/v1.json, v2.json, ...
  assets/              # images, materialized tables, MCP App HTML
```
- Folders are the groups; the Artifacts page reuses the asset file tree.
- **Index** (`nango.db`): `artifact` (`id`, `folder`, `slug`, `title`, `kind`, `latest_version`, `created_by`, `updated_at`, `source_session_id`, `content_hash`) and `artifact_version` (`artifact_id`, `version`, `created_at`, `created_by`, `provenance_json`, `size`). The index serves listing, search, filters, and "artifacts saved from this session"; it is reconciled from manifests at boot and on workspace changes, so it can always be rebuilt.
- `ArtifactStorage` stays the extension point: `local-fs` first, S3-compatible later.

### 8.3 Viewer & AI-assisted editing
- The viewer renders with the shared registry in `snapshot` mode, with version switching and delete via `DeleteConfirmDialog`.
- The Artifacts page and the Codeflow page share one layout shell: asset tree on the left, viewer in the middle, agent panel on the right.
- The viewer registers with the editor context stack so chat knows the open Artifact. Agents read it with `get_artifact` and propose a draft with `propose_artifact_edit`; the human clicks **Save** to create a new version (write barrier from [shared-state-coediting.md](./shared-state-coediting.md)).

---

## 9. Export & Sharing (Later)

All sharing is a self-contained read-only snapshot; viewers never reach `/api/*`, LLMs, or data sources.
1. **Offline HTML export**: snapshot payload + minimal viewer into `~/Nango/space/exports/<slug>.html`.
2. **`lan-http`**: unguessable `/s/<token>` route serving only the static bundle, with expiry, optional passphrase, and revoke.
3. **`s3-link`**: upload the bundle to S3-compatible storage with expiry and revoke.

---

## 10. Delivery Slices & Verification

1. **S1 — Canvas**: panel (grid, maximize, navigation), `CanvasItem` fold from `run_event`, renderer registry, `@a2ui/react` + custom catalog (`Chart`, `PlotlyChart`, `DataTable`, `KpiCard`, `Markdown`), `html`/`image`/`table` renderers, sandbox origin, `render_ui` / `render_chart` / `render_table` / `render_image` / `render_html` / `render_code` / `edit_html` with `itemId` replace semantics, shared code view, sandbox output contract (`emit_chart` / `emit_image` / `emit_table` + figure auto-capture) and vendored `plotly`/`seaborn` wheels, `DataTable` (self-owned, no table library), chat reference cards, Mermaid in chat, placement prompt rules, agent `a2ui` toggle, A2UI forms via `ask(kind: "form")`.
2. **S2 — Artifacts**: save/re-save, file bundles + index tables, folders, viewer, versions, delete.
3. **S3**: slides, Pin to Canvas for Markdown tables and Mermaid, AI-assisted artifact edits, offline HTML export, MCP Apps host + `interactiveUi`.
4. **With Codeflow (roadmap 3.4)**: `codeflow` item kind and card, sharing the A2UI renderer, code view, and Artifact save path.
5. **Later**: Canvas `action` → agent (phase 2), `lan-http` / `s3-link` sharing.

### Verification Gate
- **Hydration**: reload and a second client show identical Canvas items and revisions; an in-place update re-renders one card.
- **Shared engine**: the same payload renders identically in Canvas and the Artifact viewer (shared fixture tests).
- **Save**: save, delete the source session, reopen from another client with identical content and provenance; later live updates do not alter saved versions; re-save adds a version.
- **Index rebuild**: deleting index rows and restarting restores them from manifests.
- **A2UI**: v1.0 fixtures render through the pinned renderer; invalid components or oversize payloads return structured tool errors; a form `action` resolves a persisted interaction after daemon restart.
- **Sandbox isolation**: HTML/MCP App content cannot read host cookies/storage or call `/api/*`; CSP blocks undeclared domains.
- **MCP Apps**: with `interactiveUi: false` the extension is not advertised; view `tools/call` is limited to same-server `app`-visible tools and suspends for approval under policy.
