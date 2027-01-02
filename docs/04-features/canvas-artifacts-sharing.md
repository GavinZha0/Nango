# Canvas, A2UI v1.0, MCP Apps & Artifacts

> **Scope**: Session-scoped **Canvas** panel (replacing V1's Outcomes), chat-vs-Canvas placement rules, one shared renderer registry for Canvas and Artifacts, the official A2UI v1.0 React renderer with a Nango custom catalog (`Chart` = ECharts, `PlotlyChart` = Plotly), sandboxed HTML and **MCP Apps** hosting, file-first snapshot **Artifacts** with a SQLite index, and LAN read-only online sharing (`/s/<token>`).  
> **Status**: Phase 1–6 (Canvas, Artifacts, Slides, MCP Apps, LAN Sharing, Codeflow Card) implemented — `CanvasItem` / `CanvasBlock` / `canvas.upsert` / `OutcomeRenderer` / `ArtifactStorage` / A2UI v1.0 / Slides reducer (`packages/shared/src/canvas.ts`, `a2ui.ts`, `artifacts.ts`, `slides.ts`), kernel `canvas.upsert` + `BlobStore` hydration & rebuildable `artifact` / `artifact_version` + `artifact_share` tables (`packages/kernel`), sandbox output capture & promotion (`packages/domains/sandbox`, `SandboxOutputRegistry`), MCP Apps extension negotiation & visibility (`packages/domains/mcp-hub`, per-server `interactiveUi`), static-only `SandboxOriginServer` + `/api/mcp/apps/*`, `CanvasToolProvider` (`render_markdown`, `render_code`, `render_html`, `edit_html`, `render_table`, `render_image`, `render_chart`, `render_slides`, `edit_slides`, `render_report`, agent-gated `render_a2ui`) + `ask(kind: "form")` + `LocalArtifactStore` + `/api/artifacts/*` + `/api/share/*`, and `CanvasPanel` / `BlockList` / `RendererRegistry` / `ArtifactsView` / `ShareArtifactDialog` / `SharedArtifactView` (`/s/:token`) / `CodeflowView` / `PublishCodeflowDialog` (`SlidesView`, `McpAppView`, `A2uiView`, `EChartsView`, `PlotlyView`, `DataTable`, `ImageBlock`, `CodeView`). Planned — AI-assisted artifact editing (`get_artifact` / `propose_artifact_edit`) and Canvas Phase 2 `action → agent` (opt-in `canvasInteraction` toggle).  
> **Related Specs**: [Data Sources & Codeflow](./datasources-and-codeflow.md) · [Shared State & Co-Editing](./shared-state-coediting.md) · [MCP Hub](../03-protocols/mcp-hub.md) · [Local Tools & Sandbox](./local-tools-ssh-sandbox.md)

---

## 1. Decisions

| Topic | Decision |
|---|---|
| Naming | V1 "Outcomes" becomes **Canvas**: a second output panel next to Chat. |
| Layout | 2×2 equal cards; maximize fills the panel with **no side list** (prev/next instead). |
| Persistence | **Snapshots only.** Saving never reconstructs a workflow from chat history. Refreshable data views are **codeflows** authored by chatting with an agent ([datasources-and-codeflow.md](./datasources-and-codeflow.md)). |
| Content model | A `CanvasItem` card holds `blocks: CanvasBlock[]` (`a2ui`, `chart`, `table`, `image`, `code`, `markdown`, `card_list`, `html`, `slides`, `mcp-app`, `codeflow`), supporting both single-block deliverables and multi-block composite reports. `codeflow` and `mcp-app` are always single-block exclusive cards. |
| A2UI renderer | Official **`@a2ui/react`** + `@a2ui/web_core` (A2UI **v1.0** stable spec; renderer package pinned to exact `0.x` version) + Nango custom catalog. No self-owned protocol renderer, no CopilotKit. |
| A2UI catalog | No admin group-selection UI: two built-in profiles over the 22-component set (18 official v1.0 basic + 4 Nango custom). Canvas `render_a2ui` mounts the 13 display/data components by default (interactive inputs added in Phase 2); chat `ask(kind: "form")` mounts layout/text + the 6 input controls. |
| Charts | **ECharts** (`Chart`) for business charts, topology, and geo maps; **Plotly** (`PlotlyChart`) for scientific/ML charts produced in the sandbox. Both are A2UI custom components. |
| Engine sharing | Canvas, the Artifact viewer, chat preview cards, and shared pages use **one `BlockList` + renderer registry** and one `{ blocks }` payload format. |
| Placement | Only explicit `render_*` calls create Canvas items (MCP Apps excepted); raw tool outputs stay in chat tool cards. Mermaid and follow-ups stay in chat (see §3). |
| Tools | `render_*` creates, replaces, or appends blocks (optional `itemId`); `edit_html` / `edit_slides` patch large text incrementally (see §4). |
| Sandbox output | One contract for Pyodide and OpenSandbox: typed output refs (`image`, `plotly`, `table`) shown via `render_*`; Pyodide is a fixed standard kit incl. vendored `plotly`/`seaborn` (see §6.3–6.4). |
| Dashboards | No separate dashboard subsystem. |
| Table threshold | LLM-written Markdown tables are limited to **≤ 10 rows and ≤ 6 columns**; larger tabular output goes to Canvas. |
| Interaction | Phase 1: Canvas is display + local interaction; blocking A2UI forms render in chat via persisted `interaction`. Phase 2: Canvas `action` → agent. |
| Artifact storage | Files under `~/Nango/space/artifacts/` are the source of truth; SQLite `artifact` / `artifact_version` tables are a rebuildable index. |
| MCP Apps | Parallel Canvas kind to A2UI, enabled per **MCP server** ("Interactive UI"), not per agent. |
| A2UI toggle | Per **agent** (`a2ui`), because it mounts tools and catalog prompt tokens. |

---

## 2. Canvas Panel

- **Scope**: Canvas items belong to the session (`session.user_id`); they are private views, hydrated from dedicated `canvas.upsert` rows in `run_event` on load (no separate store or table). Canvas items are part of conversation history and cannot be manually dismissed/deleted.
- **Event & BlobStore persistence**: On every `render_*`, `edit_*`, MCP App result, or `codeflow` update, the daemon materializes the item's full `{ title, revision, blocks }` state and runs it through the existing kernel `BlobStore.maybeExternalize()` (8 KB threshold, lossless content-addressed storage under `~/Nango/data/blobs/`), recording a single `canvas.upsert` event. Hydration takes the latest `canvas.upsert` per `itemId` and reads any `blobRef` from `BlobStore`—avoiding diff-chain replay and immune to `tool.result` preview truncation.
- **Grid**: 2×2 equal cards, ordered by creation; more than four items scroll vertically. A new item auto-scrolls into view and briefly highlights. The panel opens automatically on the first item of a session.
- **In-place updates**: An item updated later (same `itemId`, e.g. the same A2UI `surfaceId` or slide deck) re-renders in its existing card and bumps `revision`; it never adds a duplicate card.
- **Maximize**: Fills the panel; header shows title, `‹ n/N ›` carousel arrows, Save/Re-save, and close (no side list or dropdown switcher). Keyboard: `←`/`→` switch items, `Esc` returns to the grid.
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

There is no **Pin to Canvas** or other chat-to-Canvas action; Markdown tables and Mermaid diagrams stay in chat.

---

## 4. Canvas Item Model & Tools

```ts
type CanvasBlockKind =
  | "a2ui"
  | "chart"
  | "table"
  | "image"
  | "code"
  | "markdown"
  | "card_list"
  | "html"
  | "slides"
  | "mcp-app"
  | "codeflow";

interface CanvasBlock {
  blockId?: string;           // optional stable id for targeted edits within a multi-block item
  kind: CanvasBlockKind;
  payload?: unknown;          // kind-specific, identical to the Artifact snapshot block payload
  blobRef?: string;           // large payloads (BlobStore) or datasetRef for tables
}

interface CanvasItem {
  id: string;                 // stable: A2UI surfaceId, deck id, or toolCallId
  title: string;
  revision: number;           // increments on each in-place update
  blocks: CanvasBlock[];      // 1 block for single deliverables; N blocks for composite reports
  provenance: { sessionId: string; taskId: string; runId: string; toolCallId?: string };
}
```

- **Exclusive cards**: `codeflow` and `mcp-app` always occupy a single-block `CanvasItem` (`blocks.length === 1`) and cannot be mixed with other blocks. All other block kinds can be freely composed in a multi-block report card.

### 4.1 Canvas tools
| Tool | Creates block(s) | Input |
|---|---|---|
| `render_a2ui` | `a2ui` | A2UI v1.0 messages (`createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`) |
| `render_chart` | `chart` (rendered via A2UI `Chart` / `PlotlyChart`) | An ECharts `option`, a Plotly `figure`, or a sandbox output `ref` |
| `render_table` | `table` | Inline rows, a `datasetRef`, or a sandbox output `ref` (≤ 300 rows / 1 MB) |
| `render_image` | `image` | A BlobStore/sandbox output `ref` or workspace file path (no remote URLs) |
| `render_html` | `html` | A full HTML document |
| `render_code` | `code` | `{ language, code, filename? }` |
| `render_report` | multi-block (`markdown`, `chart`, `table`, `image`, `code`, `card_list`) | `{ title, blocks[] }` for composite deliverables in one card |
| `render_slides` | `slides` | Slide deck document |

Other sources: MCP tools with `_meta.ui.resourceUri` (§7.2), and the codeflow tools, which create and update `codeflow` items (§5.4).

### 4.2 Updating items
- **Replace or append**: every `render_*` accepts an optional `itemId`. Passing an existing id replaces that item's content in place (same card, `revision + 1`); omitting it creates a new item. Multi-block cards can also be extended via `mode: "append"` (rejecting appends onto exclusive `codeflow` / `mcp-app` cards).
- **Tables have no `edit_table`**: deliverable tables are derived data, so row/column changes are recomputed at the source (SQL, pandas) and re-shown with `render_table(itemId, datasetRef)`; the model never resends rows. Column hide/reorder, sort, and filter are viewer-local state in `DataTable`, not data edits. A patch tool (`edit_table` with add/delete rows and columns on inline tables) is reconsidered only if a hand-curated table use case appears.
- **Incremental A2UI**: `render_a2ui` updates natively by sending `updateComponents` / `updateDataModel` for an existing `surfaceId`.
- **Code** items are replaced with `render_code(itemId, …)`; code that evolves through many edits belongs in a file or a codeflow draft, so there is no `edit_code`.
- **Incremental text edits**: large text payloads get an `edit_*` tool (accepting an optional `blockId`, defaulting to the unique matching block in the item) so the model does not resend the whole document:
  - `edit_html(itemId, edits[], blockId?)`: each edit is `{ find, replace }`, where `find` must match exactly once (the Vercel `editDocument` pattern). Failed matches return a structured error and leave the item unchanged.
  - `edit_slides(itemId, action, targetSlideIds, slides, blockId?)`: V1's pure `applySlideEdit` reducer (`insert` / `replace` / `delete`) and slide-ID immutability contract.
- Naming rule: `render_*` creates, replaces, or appends; `edit_*` patches incrementally. Both materialize the updated full item state through `BlobStore.maybeExternalize()` and emit a new `canvas.upsert` revision event.

### 4.3 Agent toggles
Optional higher-overhead or stylistic Canvas capabilities are opt-in per agent (configured under the agent editor's **Tool** tab):
- `a2ui: true` (default `false`): mounts `render_a2ui`, the A2UI form variant of `ask`, and the A2UI catalog prompt block (omitted when disabled to save system-prompt tokens).
- `canvasInteraction: true` (planned, default `false`, requires `a2ui: true`): separate opt-in toggle for Phase 2 Canvas `action → agent` interactivity; kept off by default to avoid extra prompt tokens and decorative button noise on display-oriented agents.
- `html: true` (default `false`): mounts `render_html` and `edit_html` for standalone sandboxed HTML documents/prototypes.
- `slides: true` (default `false`): mounts `render_slides` and `edit_slides` (both embed the full nested slide schema, so keeping them opt-in avoids ~600 tokens/turn on agents that do not produce decks).

Core lightweight tools (`render_chart`, `render_table`, `render_image`, `render_code`, `render_markdown`, `render_report`) are mounted by default; `render_chart` still renders through the shared ECharts/Plotly components internally.

---

## 5. Unified Renderer Registry

One registry in `packages/ui` implements `OutcomeRenderer` per `CanvasBlockKind` and is rendered via a shared `BlockList` across Canvas cards, maximized view, the Artifact viewer, chat preview thumbnails, and shared read-only pages.

- **Surfaces**: `card` (compact), `maximized`, `viewer`, `thumbnail`.
- **Modes**: `live` (active session; updates stream in) and `snapshot` (saved Artifacts, history, shared links; agent-bound actions disabled, local controls such as tabs/sort/copy/slide navigation still work).
- **Lazy loading**: ECharts, Plotly, and the A2UI renderer load on first use.

### 5.1 A2UI v1.0
- **Spec & Renderer**: A2UI **v1.0** is a stable specification (`createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`, `action`; JSON Pointer bindings `{"@path": "/..."}`; never use v0.8 names). The React renderer (`@a2ui/react` + `@a2ui/web_core` + `@a2ui/markdown-it`, importing `basicCatalog` from `@a2ui/web_core/catalogs/basic/v1`) is still on `0.x` releases (`0.17.x`), so pin exact versions, wrap in a thin `A2uiView`, and guard upgrades with contract tests over recorded v1.0 message fixtures.
- **Catalog (22 components, no admin group-selection UI)**: The official v1.0 Basic Catalog has 18 components (7 layout: `Row`, `Column`, `List`, `Card`, `Tabs`, `Modal`, `Divider`; 5 display/media: `Text` with built-in Markdown, `Image`, `Icon`, `Video`, `AudioPlayer`; 6 input: `Button`, `TextField`, `CheckBox`, `ChoicePicker`, `Slider`, `DateTimeInput`) plus 14 built-in functions. Nango adds 4 custom components: `Chart` (ECharts), `PlotlyChart`, `DataTable`, `KpiCard` (styled with Nango theme tokens). Rather than exposing an admin component-group picker, Nango mounts two built-in profiles:
  - **Canvas display profile (13 components, default for `render_a2ui`)**: `Row`, `Column`, `List`, `Card`, `Tabs`, `Divider`, `Text`, `Image`, `Icon`, `Chart`, `PlotlyChart`, `DataTable`, `KpiCard`. Interactive input controls stay off in Phase 1 (preventing dead buttons/forms on a display-only Canvas; enabled in Phase 2), and `Video` / `AudioPlayer` / `Modal` stay off by default to save prompt tokens.
  - **Chat form profile (for `ask(kind: "form")`)**: basic layout/text (`Row`, `Column`, `Card`, `Divider`, `Text`, `Icon`) + the 6 input controls (`Button`, `TextField`, `CheckBox`, `ChoicePicker`, `Slider`, `DateTimeInput`).
- **Validation & Normalization**: Server-side Zod validation runs before persisting, preceded by lightweight structural normalization for known LLM nesting quirks (V1's `normalizeRenderUiArgsJson` pattern). Unknown components, oversize payloads (default 1 MB per surface), and excessive depth/count are rejected with a structured tool error so the model can correct itself; `A2uiView` surfaces any rejected operations in an expandable warning banner.

### 5.2 DataTable
Canvas tables are typically **small aggregated results** (summaries, top-N, grouped metrics), not raw data dumps, so `DataTable` is deliberately simple. One component renders both the `table` kind (`render_table`) and the A2UI `DataTable` catalog component, in Canvas, the Artifact viewer, and snapshots.
- **No table library, no duplicate**: the chat `CompactMarkdownTable` (`packages/ui/src/components/ai-elements/message.tsx`) is extracted into one shared table shell (styles, sticky header, toolbar with copy/CSV/fullscreen). The chat Markdown table and `DataTable` both use that shell; `DataTable` only adds typed column formatting, click-to-sort, and the `truncated` badge. No virtualization, no server-side paging, no cell editing. If column filtering, grouping, or resizing is ever needed, adopt TanStack Table inside the shell without changing the item payload.
- **Size cap & export**: at most **300 rows / 1 MB** are rendered in the table (whether inline rows or a `datasetRef`). For a `datasetRef`, the daemon reads the first 300 rows for display and records `truncated: true` with the total row count; exporting CSV from a live Canvas table backed by a `datasetRef` downloads the **full dataset** from the daemon (whereas saved Artifact snapshots export the saved ≤ 300-row copy). Raw data exploration belongs in the data tools and SQL, not in Canvas.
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
2. **Phase 2 (deferred)**: Canvas `action` events start a new agent turn, gated behind a separate per-agent **Canvas interaction** toggle (default `false`) to avoid prompt-token overhead and noisy buttons on ordinary agents. Payloads are wrapped as untrusted data (same fence as inbox), debounced, and rejected when the session has an active run unless queued.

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

### 7.1 Isolation Model
- **Plain `html` blocks (`render_html`)**: rendered directly in an `<iframe srcdoc={...} sandbox="allow-scripts">` (**without** `allow-same-origin`). This gives the iframe an opaque origin (`null`) with zero access to host cookies, storage, DOM, or `/api/*`, plus an embedded CSP (`connect-src 'none'`, no external resources by default). No second port or reverse-proxy setup is needed.
- **MCP Apps (`mcp-app`) — Sandbox Origin (S3)**: MCP Apps (SEP-1865) requires a double-iframe sandbox proxy on a **different origin** from the host page. Only when MCP Apps is used does the daemon serve a static-only sandbox origin (default: a second port next to the runtime, e.g. `127.0.0.1:9311`; configurable for team servers). It serves only the sandbox proxy page (`sandbox="allow-scripts allow-same-origin"` on the outer proxy iframe, CSP-enforced inner content iframe), never `/api/*`, and the API rejects that origin (CORS, cookies, WS).

### 7.2 MCP Apps (`io.modelcontextprotocol/ui`, SEP-1865)
- **Relationship to A2UI**: both are Canvas kinds, with different trust models. A2UI is model-authored declarative JSON rendered by native trusted components; MCP Apps are server-authored HTML (`ui://` resources, `text/html;profile=mcp-app`) executed in the sandbox.
- **Enablement**: per MCP server, `interactiveUi` ("Interactive UI") in `mcp.json`, default `true`. When `false`, Nango does not advertise the extension during `initialize`, so the server falls back to text results. There is **no agent-level switch**: connections are pooled per server (and per user for personal credentials), so capability negotiation cannot vary by agent.
- **Discovery**: tools with `_meta.ui.resourceUri` link to a `ui://` resource fetched with `resources/read`; Nango may prefetch it and logs the declared CSP for audit. Tools whose `visibility` excludes `"model"` are hidden from agents.
- **Bridge**: JSON-RPC over `postMessage` via the proxy (`ui/initialize`, tool input/result notifications, theme/host context). View-originated `tools/call` is proxied by the gateway to the **same** server connection only, only for tools whose `visibility` includes `"app"`, and passes through `ToolInvoker` policy/approval and audit like model-originated calls.
- **Snapshots**: a saved MCP App Artifact stores the resource HTML, CSP metadata, and the tool input/result; it replays in snapshot mode with `tools/call` disabled.

---

## 8. Artifacts

### 8.1 Save
- **Save** calls `POST /api/artifacts/save` with `{ sessionId, itemId, revision, folder, title }`. The daemon enforces session ownership, reads that exact `revision` from `canvas.upsert` (dereferencing `BlobStore` as needed), and writes the `{ blocks }` snapshot. Client-posted payloads are never trusted.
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

## 9. Online LAN Read-Only Sharing

Nango supports **online LAN read-only sharing only** — offline HTML export, S3 link publishing (`s3-link`), and share passphrases are not supported.

- **Loopback gate**: If the runtime is bound solely to loopback (`127.0.0.1` / `::1`), sharing is **disabled directly** (no share UI entry, no banner/prompt, and share creation endpoints reject requests). Sharing is active only when the server is reachable over the LAN (e.g., bound to `0.0.0.0` or a LAN interface, or configured with `server.publicBaseUrl`).
- **Capability URL (`lan-http`)**:
  - Generates an unguessable CSPRNG token (≥ 192 bits, base64url) served at `http://<lan-host>:<port>/s/<token>`.
  - No login and no password required for LAN viewers; opening `/s/<token>` skips auth and WebSocket setup and renders a minimal read-only `SharedArtifactView` using the shared `BlockList` (`surface="viewer"`, `mode="snapshot"`).
- **Mandatory expiry & version pinning**:
  - Every share link requires a bounded TTL (preset options: `1h`, `24h`, `7d` default, `30d`; no permanent links) and supports immediate manual revocation.
  - Each link is pinned to a specific `(artifact_id, version)` snapshot so later versions never silently alter an already-shared link. Deleting an Artifact cascades revocation/cleanup of its shares.
- **Storage (`nango.db`)**:
  - Runtime table `artifact_share` (`id`, `token_hash`, `artifact_id`, `version`, `created_by`, `created_at`, `expires_at`, `revoked_at`, `view_count`, `last_viewed_at`).
  - Only `SHA-256(token)` is persisted (plaintext token is returned once on creation and never logged).
  - **Explicit cascade (no FK `ON DELETE CASCADE`)**: `artifact_share` intentionally omits a foreign key cascade to `artifact(id)` because `LocalArtifactStore.reconcileIndex()` rebuilds the derived `artifact` index via `DELETE FROM artifact` at boot/reload; instead, `LocalArtifactStore.delete()` explicitly deletes associated share rows so index rebuilds never wipe live share links.
- **Routes & security boundaries**:
  - Authenticated management routes: `POST /api/artifacts/:id/shares`, `GET /api/artifacts/:id/shares`, `DELETE /api/shares/:shareId`.
  - Unauthenticated read-only routes (rate-limited, never reading/writing `nango_session` cookies): `GET /api/share/:token` and `GET /api/share/:token/assets/:filename` (strictly scoped to the pinned Artifact's assets).
  - Expired, revoked, and nonexistent tokens all return `404` with a neutral invalid/expired page.
  - Response DTO strips internal metadata (`sessionId`, `userId`, `provenance`, workspace paths).
  - Security headers on share page & responses: `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow`, `Cache-Control: private, no-store`, strict CSP with `frame-ancestors 'none'`. HTML blocks stay inside opaque-origin `sandbox="allow-scripts"` iframes and MCP Apps run in snapshot mode with `tools/call` disabled.

---

## 10. Delivery Slices & Verification

1. **S1 — Canvas (Implemented)**: panel (grid, maximize with `‹ n/N ›` header carousel arrows, keyboard navigation), `CanvasItem` (`blocks: CanvasBlock[]`) persisted via `canvas.upsert` + kernel `BlobStore` (8 KB threshold), `BlockList` + renderer registry, `@a2ui/react` + `@a2ui/web_core` (v1.0 display & form profiles + 4 Nango custom components `Chart`, `PlotlyChart`, `DataTable`, `KpiCard` + server-side arg normalizer & rejected diagnostics), `html` (`srcdoc` + `sandbox="allow-scripts"` opaque origin) / `image` / `table` / `markdown` / `card_list` renderers, `render_a2ui` / `render_chart` / `render_table` / `render_image` / `render_html` / `render_code` / `render_report` / `edit_html` with `itemId` replace/append semantics, shared code view, sandbox output contract (`emit_chart` / `emit_image` / `emit_table` + figure auto-capture) and vendored `plotly`/`seaborn` wheels, `DataTable` (self-owned, no table library), chat reference cards, Mermaid in chat, placement prompt rules, agent `a2ui` toggle, A2UI forms via `ask(kind: "form")`.
2. **S2 — Artifacts (Implemented)**: save/re-save, file bundles + index tables, folders, viewer, versions, delete.
3. **S3 (Implemented except AI-assisted artifact edits)**: slides, dedicated sandbox origin + MCP Apps host + `interactiveUi`, LAN read-only online sharing (`/s/<token>`). Planned: AI-assisted artifact edits (`get_artifact` / `propose_artifact_edit`).
4. **With Codeflow (roadmap 3.4, Implemented)**: `codeflow` item kind and card (`CodeflowView` + `PublishCodeflowDialog`), sharing the A2UI renderer, code view, and Artifact save path.
5. **Later**: Canvas `action` → agent (phase 2, opt-in per-agent **Canvas interaction** toggle, default `false`).

### Verification Gate
- **Hydration**: reload and a second client show identical Canvas items and revisions; an in-place update re-renders one card.
- **Shared engine**: the same payload renders identically in Canvas and the Artifact viewer (shared fixture tests).
- **Save**: save, delete the source session, reopen from another client with identical content and provenance; later live updates do not alter saved versions; re-save adds a version.
- **Index rebuild**: deleting index rows and restarting restores them from manifests.
- **A2UI**: v1.0 fixtures render through the pinned renderer; invalid components or oversize payloads return structured tool errors; a form `action` resolves a persisted interaction after daemon restart.
- **Sandbox isolation**: HTML/MCP App content cannot read host cookies/storage or call `/api/*`; CSP blocks undeclared domains.
- **MCP Apps**: with `interactiveUi: false` the extension is not advertised; view `tools/call` is limited to same-server `app`-visible tools and suspends for approval under policy.
