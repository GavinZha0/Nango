# Data Sources, DuckDB/Parquet Cache & Codeflow

> **Scope**: Multi-source database adapters (`postgres`, `mysql`, `mariadb`, `sqlite`; planned `vertica`), embedded DuckDB 2.0 + immutable Parquet generation caching (`packages/domains/datasource`), and **Codeflow**: deterministic, parameterized data-analysis flows authored by an agent as code, orchestrated in a QuickJS WASM sandbox through host primitives (`nango.sql`, `nango.python`, `nango.mcp`), rendered as one A2UI view, with step lineage, async cancellable refresh, and explicit snapshots (`packages/domains/codeflow`).  
> **Status**: Implemented — `datasources.yaml`, native drivers (`pg`, `mysql2`, `node:sqlite`) with `:param` bindings, SQL AST guards, embedded DuckDB 2.0 → Parquet per-user slot cache & immutable Codeflow generations (`gen/<runId>/<stepId>/`), `TableData` contract, full `packages/domains/codeflow` engine & UI (QuickJS WASM deferred-promise orchestrator, `nango.{sql,python,mcp}`, step recorder, auto-layout & A2UI template assembler, `CodeflowExecutor` with single-flight cancellation & scheduled `targetType: codeflow` execution, `LocalCodeflowStore` with 10-version `.history/` and `codeflows/` write protection, `CodeflowToolProvider` + `nango.d.ts` prompt block, `/api/codeflows/*` routes, Canvas `CodeflowView` card & `PublishCodeflowDialog`, dedicated `CodeflowsView` page with version restore / Edit with AI / Save Artifact, `ScheduleEditor` codeflow target, `DATA_ANALYST_AGENT_TEMPLATE`), tools `describe_data_source` / `extract_dataset_by_sql` / `run_skill_sql_on_db`, DataSource UI. Planned — Vertica, local browser filters (`scope: "local"`), step graph view, step result caching, and exploration Code Mode tool.  
> **Related Specs**: [Semantic Layer (Proposed)](./semantic-layer.md) · [Local Tools, SSH & Sandbox](./local-tools-ssh-sandbox.md) · [Credentials & Auth](../01-architecture/credentials-and-auth.md) · [Safety Guardrails](../01-architecture/security-and-guardrails.md)

---

## 1. Architecture Overview

Nango separates **exploration** (the LLM writes SQL/Python in chat and authors a codeflow) from **deterministic execution** (the published codeflow re-runs with zero LLM calls whenever the user changes inputs, clicks Run, or a schedule fires).

Instead of forcing every 3-line data-glue transform (date formatting, time zones, precision rounding, enum mapping, JSON reshaping, conditional follow-up queries) into rigid DAG nodes with predeclared data formats, each **codeflow** is a readable JavaScript file: orchestration code executed inside a zero-I/O **QuickJS WASM** sandbox that reaches external systems only through typed host primitives. Heavy computation runs as Python steps in the sandbox. The output is a set of typed results (values, tables, charts, images) laid out as **one A2UI view**.

```mermaid
flowchart TD
    Chat["Chat with an analysis agent"] -->|"create / patch / validate / run"| Draft["Codeflow draft<br/>(Canvas codeflow card: Result · Code · Steps)"]
    Draft -->|"user clicks Save to Codeflows"| File["~/Nango/space/codeflows/&lt;group&gt;/&lt;slug&gt;.codeflow.js<br/>(meta.inputs + optional view + async run)"]
    File --> Page["Codeflow page<br/>(filters, Run/Cancel, Edit with AI)"]
    File --> Sched["schedules.yaml<br/>targetType: codeflow"]

    Draft & Page & Sched --> Exec["CodeflowExecutor (kernel Executor)<br/>async cancellable task, single-flight"]
    Exec --> QJS["QuickJS WASM orchestrator<br/>(no FS / no network / no secrets / memory & time cap)"]
    QJS -->|"nango.sql(src, sql, params)"| DS["DataSource Service<br/>pushdown + SQL AST policy → Parquet dataset"]
    QJS -->|"nango.python({ datasets, code })"| SBX["Sandbox (global sandbox.mode)<br/>read-only dataset mounts"]
    QJS -->|"nango.mcp(tool, args)"| MCP["MCP Hub (read-only, no-approval tools)"]
    DS & SBX & MCP --> Steps["Step recorder<br/>(step list + lineage edges)"]
    QJS -->|"return results"| View["A2UI view (template or auto layout)<br/>shared Canvas renderer"]
    View -->|"explicit Save"| Snap["Artifact snapshot"]
```

---

## 2. Multi-Source Data Sources & DuckDB/Parquet Cache (`packages/domains/datasource`)

### 2.1 File-First Configuration (`~/Nango/space/config/datasources.yaml`)

```yaml
sources:
  - id: prod_pg
    name: prod_pg
    description: "Production orders & billing PostgreSQL replica"
    enabled: true
    kind: database                         # only "database" today
    provider: postgres                     # postgres | mysql | mariadb | sqlite (planned: vertica)
    host: "10.0.8.20"
    port: 5432
    database: analytics                    # file path for sqlite (path-jail checked)
    credentialRef: "prod-pg-ro"             # Logical vault name (basic_auth: username + password)
    ssl: false
    readOnly: true                         # default true
    tableAllowlist: ["orders", "customers", "tickets"]
    tableDenylist: ["users_pii"]
    maxRows: 500000                        # default 500000 (max 5,000,000)
    timeoutSec: 60                         # default 60 (max 600)
```

### 2.2 Dialect Consistency & True Source-Side Pushdown (Resolves V1 RV-1)
In V1, Postgres/MySQL queries went through DuckDB `ATTACH`, causing dialect mismatches between SQL AST policy validation and DuckDB execution and risking full-table pulls for `GROUP BY`/`JOIN`.

In V2:
- **Native Driver Execution First**: `postgres` (`pg` + `pg-cursor`), `mysql`/`mariadb` (`mysql2`), and `sqlite` (`node:sqlite`) execute parameterized read-only SQL **directly on the source database**—guaranteeing true source-side `WHERE`/`GROUP BY`/`JOIN` pushdown and 100% dialect parity with the SQL AST PreCheck hook.
- **Streaming to Embedded DuckDB 2.0 → Parquet**: Native driver row batches stream into embedded DuckDB 2.0 to emit typed Parquet files (ZSTD, `ROW_GROUP_SIZE 100000`) under `~/Nango/data/cache/datasource/`.
- **Vertica Bound (Planned)**: `vertica-nodejs` enforces an explicit server-side `maxRows` / byte cap before converting to Parquet so V8 heap usage stays bounded.

### 2.3 Two-Tier Parquet Cache Layout & GC (Resolves V1 RV-4)
- **Chat Exploration Slots (`~/Nango/data/cache/datasource/slots/<userId>/<datasetName>/part-001.parquet`)**:
  - Per-user variable/slot semantics: prevents two teammates on a shared Linux server from overwriting each other's identically named exploration tables (e.g. `orders`). Re-extracting under the same `(userId, datasetName)` with a new `queryHash` atomically swaps via `tmp → rename` (`replacedPrior: true`); identical `queryHash` within the TTL (default 3600s) is an instant cache hit unless `forceRefresh`.
- **Immutable Codeflow Generations (`~/Nango/data/cache/datasource/gen/<runId>/<stepId>/`)**:
  - Every codeflow run writes to an immutable generation directory so concurrent refreshes or in-flight sandbox readers can never observe overwritten files. Codeflow files and Artifacts are equal-rights shared team assets.
- **Bounded Disk Lifecycle (Planned)**: Boot-time sweep removes orphaned `.tmp-*` and stale generations; lazy TTL GC keeps disk usage bounded without a heavy background daemon.

### 2.4 DataSource Agent Tools
Mounted only for data sources bound to the agent (`dataSources: [...]`), whose summaries are injected under `## Available Data Sources`.
- `describe_data_source`: Inspect tables/columns of a bound source.
- `extract_dataset_by_sql(dataSourceId, sql, datasetName?, previewLimit?, forceRefresh?)`: Validates single-statement read-only SQL via the `sql-hard` / `sql-policy` guards, writes Parquet (defaulting `datasetName` to `<dataSourceId>_<sha256(sql)[0..8]>`), and returns the resolved `datasetName` plus a bounded preview (`columns`, `totalRows`, `returnedRows` — default 10 / max 200, `rows`, `truncated`, `cacheHit`, `replacedPrior`, and virtual mount path `./tmp/data/<datasetName>/`).
- `run_skill_sql_on_db`: Reads reviewed `.sql` from `~/Nango/space/skills/` and reuses the exact same extraction service (see [skills-and-kb.md](./skills-and-kb.md)).

---

## 3. Unified Data Contract: `TableData` vs. `PreviewData`

Underlying services produce authoritative `TableData` and project bounded views for each consumer:

```ts
export type TableData =
  | {
      kind: "table";
      storage: "inline";
      complete: true;
      schema: ColumnSchema[];
      rowCount: number;
      rows: Record<string, unknown>[];       // <= 1,000 rows & <= 1 MB
      provenance: TableProvenance;
    }
  | {
      kind: "table";
      storage: "dataset";
      complete: true;
      schema: ColumnSchema[];
      rowCount: number;
      datasetRef: string;                    // Opaque immutable generation ref (never raw host path)
      provenance: TableProvenance;
    };
```

**Hard Completeness Invariants**:
1. **Strict Separation**: `PreviewData` (returned to Chat LLMs) is **never** bindable into a codeflow data model or downstream `nango.python()` inputs—preventing truncated 5-row previews from being plotted as complete data.
2. **Handle Bypass (Resolves V1 RV-6)**: Chat chart/table tools return only a lightweight handle + summary to LLM history; the UI fetches the complete payload from the daemon by handle and renders it on demand. Extraction results stay in their chat tool cards; deliverable tables reach Canvas via `render_table(datasetRef)` (see [canvas-artifacts-sharing.md](./canvas-artifacts-sharing.md)).
3. **Explicit Budgets**:
   - LLM preview: default 10 rows (max 200 rows) today; planned 50 KB byte cap.
   - Codeflow inline table: ≤ 1,000 rows and ≤ 1 MB (larger tables automatically use `storage: "dataset"` Parquet).
   - Python `nango.emit(values)`: ≤ 64 KB structured JSON; large tables written directly to Parquet in the run's output staging dir and promoted by the host into `TableData`.

---

## 4. Codeflow (`packages/domains/codeflow`)

> Implemented in `packages/domains/codeflow`, `packages/runtime` (`CodeflowToolProvider`, `/api/codeflows/*`, `ScheduleTrigger` `targetType: "codeflow"`), and `packages/ui` (`CodeflowView`, `PublishCodeflowDialog`, `CodeflowsView`). Deferred enhancements are tracked in §6.

### 4.1 What a Codeflow Is (and Is Not)

A **codeflow** is an AI-authored, parameterized, re-runnable piece of analysis code. An agent writes it once in chat; afterwards it runs with **zero LLM calls**, so it is cheap, deterministic, and safe to schedule.

**Why code instead of a DAG workflow.** A DAG workflow needs every node defined up front, and every edge needs a predeclared data format; most real effort goes into adapters between nodes. In a codeflow, every allowed host primitive is a potential "node", and nodes are connected by ordinary code. Small mismatches between steps (date formats, time zones, JSON shapes, precision, enum mapping) and control flow (parallel queries, conditional follow-up queries) are written as plain JavaScript by the LLM at authoring time. A node/edge graph can still be derived later from the recorded steps for visualization.

**First target scenario: data analysis.** Fetch data from one or more data sources, run analysis code in the sandbox, and present charts, tables, KPIs, and conclusions as one view (a single chart, a report, or a multi-chart view with a filter bar). Other scenarios are added after this one is implemented and validated.

**Relationship to other features.**
- **Canvas / Artifacts** hold *snapshots* that never refresh. Anything that must be re-run with new inputs or on a schedule is a codeflow.
- **`render_*` tools** are for one-off results in a chat. They are agent tools called by the LLM inside a chat session, so a codeflow never calls them; instead a codeflow returns results that render through the **same renderer** (see [canvas-artifacts-sharing.md](./canvas-artifacts-sharing.md)).
- **Agents** take part only at authoring time (create, run, self-repair, later edits). Run time has no agent.

**Relation to Code Mode and similar products.** Codeflow borrows its execution model from *Code Mode* (Claude Code Code Mode, Cloudflare Code Mode, Anthropic's "code execution with MCP"): the LLM writes JavaScript that calls tools through sandboxed host bindings, chains and parallelizes calls in code, and returns only what is needed. The difference is the lifecycle: Code Mode code is ephemeral, runs once per turn, and its result goes back to the LLM; a codeflow is **persisted** after it works, re-runs without an LLM, and its result goes to people. The product shape is closest to parameterized analysis apps such as Hex or Marimo apps. Unlike workflow engines such as n8n (JSON graph with code nodes) or Temporal (durable workflow code), codeflows are short read-only runs, so they need neither a node graph nor durable step persistence. (The open-source `braedonsaunders/codeflow` is an unrelated codebase-visualization tool with the same name.)

**Code vs. JSON.** Logic that varies is code (`run()`); everything that must be readable without execution is a static literal (`meta`, `view`). JSON graphs are easier to visualize and validate, but LLMs write general-purpose code far more reliably than a custom graph format, and glue logic in a graph ends up in "code nodes" anyway. The structural benefits of a graph come back through recorded steps and a later generated graph.

**Not in scope (first version).**
- Side effects: codeflows are **read-only** (no writes to databases or files, no messages). Write-capable steps are a later extension.
- LLM calls at run time (a possible later opt-in `nango.llm` step would give up determinism and needs its own decision).
- Calling arbitrary agent tools: only the three primitives in §4.5. A later `nango.tool(name, args)` may open other tools that are registered as read-only.
- A separate dashboard module composing several codeflows. A multi-chart view with filters inside **one** codeflow is in scope.
- A visual drag-and-drop editor; the first version shows code and a step list.
- Codeflow-specific test cases (not needed for now).

### 4.2 Decisions
| Topic | Decision |
|---|---|
| Name | **Codeflow** everywhere (docs, UI, `codeflows/` directory, executor kind, schedule `targetType`). |
| Orchestration | JavaScript in QuickJS; Python only as computation steps via `nango.python`. |
| Output | `run()` returns typed **results** (values, tables, charts, images). An optional static A2UI `view` lays them out; without a `view` the host auto-lays them out (§4.4). One view per codeflow, rendered by the shared Canvas renderer. |
| Filters | `meta.inputs` render as the filter bar. Phase 1: changing a filter re-runs the codeflow. Phase 2: `scope: "local"` filters slice already-returned data in the browser without a re-run (§4.6). |
| Lineage | First version shows a **step list**; a read-only graph comes later from the same step records. |
| Authoring | Agent tools `create_codeflow`, `patch_codeflow`, `validate_codeflow`, `run_codeflow` (plus read-only `list_codeflows` / `get_codeflow`). There is one `run_codeflow`, not a separate test run: a run is a run; only what happens afterwards differs. |
| Drafts and publishing | Agents only edit **drafts** (no approval needed). A draft becomes a shared codeflow only when the user clicks **Save to Codeflows** (§4.8). |
| Presentation | In chat: a Canvas `codeflow` card with **Result / Code / Steps** tabs. Outside chat: a dedicated **Codeflow page** that shares its layout shell and co-editing mechanism with the Artifacts page (§4.10). |
| Sandbox | Python steps use the global `sandbox.mode`; codeflows do not choose a backend. |
| Credentials | Data sources use **shared credentials** only, so any member and any schedule can run a published codeflow. |
| Read-only | First version is read-only; write steps are a later extension. |
| Scheduling | Published codeflows only, default inputs, notification on completion or failure. Post-run actions (save as Artifact, email, upload to S3) are a later, schedule-wide feature ([triggers](./triggers-board-observability.md)). |
| Agent | Any agent with the `codeflow` tool group can author codeflows. Nango ships a `data-analyst` **reference template** only (§4.11). |
| API description | The codeflow prompt block describes `nango.*` and result kinds as a TypeScript declaration (`nango.d.ts`), the Code Mode practice of giving models a typed API (§4.9). |
| Versions | `meta.version` is set by the daemon: 1 on first publish, +1 on every later save. The last **10** published versions are kept and can be restored (§4.8). |
| Determinism | Zero LLM calls during a run. |

### 4.3 Lifecycle and Usage

1. **Ask.** The user chats with an analysis agent and describes the need ("Q3 revenue vs target by region, with anomalous orders").
2. **Explore (optional).** The agent may first explore with normal tools (`describe_data_source`, `extract_dataset_by_sql`, `run_code`). These outputs stay in chat tool cards.
3. **Author a draft.** The agent calls `create_codeflow`. The draft appears as a `codeflow` card in Canvas (Code tab filled, no result yet).
4. **Validate and run.** The agent calls `validate_codeflow` (static checks, no queries) and `run_codeflow` with inputs. The card's Result tab shows the rendered view and the Steps tab shows each step; the model receives a bounded summary (§4.7).
5. **Self-repair.** On errors, wrong numbers, or an unsuitable layout, the agent fixes the draft with `patch_codeflow` and runs again, until the result is right. Every change bumps the card's revision.
6. **Present.** The agent explains the result in chat. It may also add one-off `render_*` items (for example a commentary chart), but these are chat-only and not part of the codeflow.
7. **Deliver.** The user reviews the card and clicks **Save to Codeflows**, choosing a group and confirming the name. This writes the shared file; nothing is shared before this click.
8. **Reuse.** On the Codeflow page any member opens it, changes filters, runs, cancels, and saves a result as an Artifact snapshot. It can also be scheduled.
9. **Improve.** **Edit with AI** on the Codeflow page opens the agent panel next to the codeflow. The agent creates a draft from the published file (`create_codeflow` with `fromSlug`), iterates the same way, and the user saves the draft back over the file after reviewing the diff.

### 4.4 File Format (`~/Nango/space/codeflows/<group>/<slug>.codeflow.js`)

Each file has up to three exports. `meta` and `view` are static object literals, parsed without executing `run()`, so the inputs form, the view, and the step preview are available before any query runs.

| Export | Required | Purpose |
|---|---|---|
| `meta` | Yes | `title`, `description`, `version` (daemon-managed, see §4.8), and `inputs` (the filter definitions: `date`, `dateRange`, `enum`, `multiEnum`, `number`, `string`, each with `label` and `default`) |
| `view` | No | A2UI component list (basic catalog + Nango catalog). Components bind to result paths with `{"@path": "/..."}`. |
| `run(inputs, nango)` | Yes | Async orchestration; returns the **results object** |

**Results object.** `run()` returns a plain JSON object. Its values are:
- **Values**: numbers, strings, booleans, small objects (KPIs, conclusions, labels).
- **Tables**: `TableData` from `nango.sql` or from Python `tables`.
- **Charts**: Plotly figures from Python `charts`, or ECharts options built in JS with `nango.echarts(option)`.
- **Images**: image refs from Python `images`.

**Two ways to lay out results.**
- **Auto layout (no `view`)**: the host walks the top-level keys of the results object in order and renders one card per key in a responsive grid: number → `KpiCard`, string → `Markdown`, table → `DataTable`, chart → `Chart` / `PlotlyChart`, image → `Image`. This is the recommended start: simple for the model, and hard to get wrong.
- **Template (`view` present)**: a fixed layout for reports and multi-chart views. Data-dependent repetition (for example one chart per region) uses the A2UI template-list binding (children bound to an array path), so `run()` never generates components. The template stays fixed while the data changes.

Example with a template view and a filter bar:

```js
export const meta = {
  title: "Q3 Revenue & Anomaly Breakdown",
  description: "Revenue vs target by region with anomalous order lookup",
  version: 3, // daemon-managed
  inputs: {
    period: { type: "dateRange", label: "Period", default: ["2026-07-01", "2026-09-30"] },
    region: { type: "enum", label: "Region", options: ["US", "EU", "APAC"], default: "US" },
  },
};

export const view = [
  { id: "root", component: "Column", children: ["kpis", "trend", "dist", "tickets"] },
  { id: "kpis", component: "Row", children: ["revenue", "anomalies"] },
  { id: "revenue", component: "KpiCard", label: "Revenue", value: { "@path": "/revenue" } },
  { id: "anomalies", component: "KpiCard", label: "Anomalies", value: { "@path": "/anomalyCount" } },
  { id: "trend", component: "Chart", option: { "@path": "/trend" } },
  { id: "dist", component: "PlotlyChart", figure: { "@path": "/distribution" } },
  { id: "tickets", component: "DataTable", data: { "@path": "/tickets" } },
];

export async function run(inputs, nango) {
  const [from, to] = inputs.period;
  const [orders, targets] = await Promise.all([
    nango.sql("prod_pg", "SELECT id, day, amount FROM orders WHERE day BETWEEN :from AND :to AND region = :region", {
      from, to, region: inputs.region,
    }),
    nango.sql("analytics_mysql", "SELECT month, target FROM targets WHERE region = :region", {
      region: inputs.region,
    }),
  ]);

  const py = await nango.python({
    datasets: { orders, targets },
    code: `
import plotly.express as px
df = nango.read_table("orders")
df["z"] = (df.amount - df.amount.mean()) / df.amount.std()
nango.emit_table(df.groupby("day", as_index=False).amount.sum(), name="daily")
nango.emit_chart(px.box(df, y="amount", points="outliers"), name="distribution")
nango.emit(anomaly_ids=df[df.z > 3].id.tolist(), revenue=float(df.amount.sum()))
`,
  });

  const ids = py.values.anomaly_ids;
  const tickets = ids.length
    ? await nango.sql("prod_pg", "SELECT id, title, status FROM tickets WHERE order_id IN (:ids)", { ids })
    : nango.emptyTable(["id", "title", "status"]);

  return {
    revenue: py.values.revenue,
    anomalyCount: ids.length,
    trend: nango.echarts({
      dataset: { source: py.tables.daily },
      xAxis: { type: "time" },
      yAxis: {},
      series: [{ type: "line", encode: { x: "day", y: "amount" } }],
    }),
    distribution: py.charts.distribution,
    tickets,
  };
}
```

Without the `view` export, the same `run()` renders by auto layout as two KPI cards, a line chart, a box plot, and a table.

### 4.5 Run Time: QuickJS and Host Primitives (`nango.*`)

The QuickJS runtime has **no filesystem, no network, no env/secrets, a memory ceiling (e.g. 64 MB), and an interrupt deadline**. All external work crosses three typed host bridges:

| Primitive | Host service | Governance and guarantees |
|---|---|---|
| `nango.sql(source, sql, params)` | `DataSourceService` | Named `:param` binding, SQL AST read-only check, native pushdown, shared credentials only; returns `TableData` (inline or immutable Parquet `datasetRef`) |
| `nango.python({ datasets, params, code })` | `SandboxService` | Runs in the global `sandbox.mode` backend with the shared output contract ([canvas](./canvas-artifacts-sharing.md)); returns `{ values, tables, charts, images }` |
| `nango.mcp(toolName, args)` | `McpHubToolProvider` via `ToolInvoker` | Only tools that are read-only and need no approval; anything that would suspend for approval fails the run |

Pure helpers (no I/O, no step record): `nango.echarts(option)` marks an ECharts option as a chart result; `nango.emptyTable(columns)` returns an empty complete table.

- **Sandbox backend**: if Python code imports packages outside the Pyodide standard kit while `sandbox.mode` is Pyodide, `validate_codeflow` warns from a static import scan and the run fails with a structured error naming the package.
- **Credentials**: a codeflow is a shared asset and may run unattended, so `validate_codeflow` rejects data sources or MCP servers that resolve only through personal credentials. Anyone allowed to run the codeflow sees what the shared credential can read; this matches the equal-rights small-team model.
- **QuickJS async bridging & lexical safety (implementation contracts)**:
  - **Deferred-Promise bridge**: Async host primitives (`nango.sql`, `nango.python`, `nango.mcp`) cross the QuickJS WASM boundary via Deferred Promises (`vm.newPromise()`) driven by a host `runtime.executePendingJobs()` loop (not Emscripten Asyncify), with a CPU interrupt handler, 64 MB memory ceiling, and `AbortSignal` propagation.
  - **Lexical-aware source transform & version stamping**: `transformCodeflowSource` and `stampCodeflowVersion` use a JS lexical scanner that skips single/double-quoted strings, template literals (including nested `${...}`), and `//` / `/* */` comments. Top-level `import` is rejected and top-level `export` is stripped only outside strings/comments, so embedded Python `import pandas as pd` inside template literals and `{}` inside `meta.description` are handled safely.
  - **Single shared execution pipeline**: `runCodeflowPipeline` (`packages/domains/codeflow/src/pipeline.ts`) is the sole `parse → resolveInputs → execute → assemble` entry point shared by `CodeflowExecutor`, `CodeflowToolProvider` (`run_codeflow`), and `POST /api/codeflows/run`.
- **Result assembly**: All intermediate Codeflow data (`nango.sql`, `nango.python`, Parquet generations) is **100% complete and never truncated** (Codeflow runs with zero LLM calls, so there is no token budget on intermediate data). Only the final UI `DataTable` display projection slices the first **300 rows** while preserving `totalRows`, `truncated`, and the full `datasetRef` for full CSV export. The `view` is validated against the A2UI catalog in `validate_codeflow` and again before rendering.

### 4.6 Filters

Filters are how users slice a codeflow without editing it; they are declared once in `meta.inputs`.
- **Phase 1 (re-run filters)**: the inputs render as a filter bar above the Result (Codeflow page and Canvas card). Changing values and clicking **Apply** runs the codeflow with the new inputs (single-flight cancels the previous run). This suits filters that must reach the data source, such as time ranges.
- **Phase 2 (local filters)**: an input marked `scope: "local"` is bound into the client-side A2UI data model (A2UI input components such as `ChoicePicker` and `DateTimeInput` use two-way local binding). `DataTable` and chart components accept a `filterBy` mapping (column → filter path) and slice the already-returned data in the browser, with no re-run. This suits enum breakdowns over small aggregated results.
- **Adding filters with AI**: "add a region filter" is a normal codeflow edit (new `meta.inputs` entry plus its use in SQL or in a `filterBy` binding), done through a draft like any other change.

### 4.7 Step List and Run Summary

- Every `nango.sql` / `nango.python` / `nango.mcp` call records a `CodeflowStep` (`stepId`, `kind`, `label`, `inputRefs[]`, `outputRef`, `rowCount`, `durationMs`, `status`, `error`). Passing a result into a later call records the edge (`sql_1 → py_1`). The first version renders these as a **step list**; a read-only graph comes later from the same records. A static scan of `nango.*` call sites gives a step preview before running.
- **Run summary for the model** (`run_codeflow` result, bounded): status, error with step id and source line, the step list, and for each result key its kind plus a short summary (values, table schema + row count + first 5 rows, chart type/trace types, image size). Full rows, figures, and pixels never enter the LLM context. The agent uses this summary to self-repair and to explain the result.

### 4.8 Drafts and Publishing

- **Draft = the Canvas `codeflow` item.** `create_codeflow` creates the item (`itemId` = draft id), `patch_codeflow` edits it, and every change is a new revision folded from `run_event`, exactly like other Canvas items. Drafts are private to the session owner and never touch the shared workspace, so authoring needs no approval.
- **Publish = Save to Codeflows.** A user click (`POST /api/codeflows/publish` with `{ sessionId, itemId, revision, group, slug }`); the daemon folds the draft at that revision, validates it, and writes `codeflows/<group>/<slug>.codeflow.js`. Agents cannot publish; the click is the human approval. `codeflows/` is write-protected for generic file tools.
- **Editing a published codeflow**: `create_codeflow({ fromSlug })` copies the file into a new draft that remembers the base content hash. Saving shows a diff and overwrites the file; if the file changed since the draft was created, the user must confirm overwriting.
- **Groups**: subdirectories of `codeflows/` (like test suites), managed on the Codeflow page.
- **Versions**: `meta.version` is owned by the daemon; agents and drafts cannot set it (any value in a draft is replaced on save). The first publish writes version 1; each later save of the same codeflow increments it by one. Before overwriting, the daemon moves the current file to `codeflows/.history/<group>/<slug>/v<N>.codeflow.js` and prunes everything beyond the **10 most recent** previous versions. The Codeflow page lists versions (author, time, diff against current) and **Restore**, which saves the old content as a new version (history is never rewritten). Renaming or moving a codeflow moves its history; deleting it deletes its history. `.history/` is part of the shared workspace (it syncs with the files) and is write-protected like the rest of `codeflows/`.

### 4.9 Agent Tools

| Tool | Purpose |
|---|---|
| `list_codeflows()` / `get_codeflow(slug)` | Read published codeflows (code, meta, last run status) |
| `create_codeflow({ title, code } \| { fromSlug })` | Create a draft (Canvas `codeflow` card) and validate it |
| `patch_codeflow(draftId, edits[])` | `{ find, replace }` edits that must match exactly once (same pattern as `edit_html`), then re-validate |
| `validate_codeflow(draftId \| slug)` | Static checks only: QuickJS syntax, `meta.inputs` schema, `view` catalog validation, referenced data sources exist and use shared credentials, SQL AST check, Python import scan; no external queries |
| `run_codeflow(draftId \| slug, inputs?)` | Run through `CodeflowExecutor` (missing inputs use defaults); update the card's Result and Steps tabs; return the run summary (§4.7) |

The tools form the `codeflow` tool group. Enabling the group also mounts a codeflow prompt block, only when enabled to save tokens:
- **Typed API (`nango.d.ts`)**: the `nango.*` primitives, helpers, `TableData`, Python result shapes, and result kinds as a TypeScript declaration, plus a union type of the data source ids bound to the agent. Table schemas stay on demand through `describe_data_source` to keep the block small.
- File format, auto layout vs. template rules, filter rules, and the self-repair loop.

`validate_codeflow` checks calls against the same declaration (known primitive, required arguments, known data source id, returned keys used by the `view`). Full TypeScript type checking of codeflow code is not planned for the first version.

### 4.10 Presentation: Canvas Card and Codeflow Page

- **Canvas `codeflow` card** (chat): tabs **Result** (filter bar + rendered view), **Code** (shared code renderer), **Steps** (step list), keeping a draft's code and its latest result together. Actions: Run, Save to Codeflows, Save result as Artifact. See [canvas-artifacts-sharing.md](./canvas-artifacts-sharing.md).
- **Codeflow page** (outside chat): a dedicated page, because codeflows are living source assets (grouped, editable, runnable, schedulable), while Artifacts are frozen snapshots.
  - Left: group tree and codeflow list (file-backed, shared workspace).
  - Main: the same Result / Code / Steps renderer as the Canvas card, with Run / Cancel, Save result as Artifact, Schedule, rename/move, and delete (`DeleteConfirmDialog`).
  - Right: **Edit with AI** agent panel. The page registers the open codeflow (and any open draft) with the shared editor context, so the agent sees what the user sees (see [shared-state-coediting.md](./shared-state-coediting.md)).
- **Shared with Artifacts**: the Codeflow page and the Artifacts page use one layout shell (asset tree, main viewer, agent panel), one renderer registry, and one co-editing mechanism (agent edits a working copy; the user saves). An Artifact saved from a codeflow run links back with **Open source codeflow**.

### 4.11 Reference Agent Template

Nango ships a `data-analyst` **reference template**, not a ready-made production agent. It documents the intended flow (explore → create draft → validate → run → self-repair → explain → suggest publishing) and when to use one-off `render_*` instead of a codeflow (one-time questions vs. analyses that will be re-run or scheduled). Users copy it into their own agent with their own data sources, models, and instructions, or ask an agent to help build one. Any agent with the `codeflow` tool group enabled can author codeflows; the template is only a guide.

---

## 5. Async Runs, Cancellation & Explicit Snapshot Semantics (Resolves RV-7 & RV-8)

- **Kernel executor & HTTP execution paths**:
  - **Scheduled & background runs (`CodeflowExecutor`)**: submit a kernel `task` (`strategy: "codeflow"`, `executorKind: "codeflow"`), persist the `CodeflowRunResult` in `BlobStore`, and enforce single-flight cancellation per `(userId, slug)` by propagating `AbortSignal` to QuickJS, active SQL queries, and sandbox processes.
  - **Interactive UI runs (`POST /api/codeflows/run`)**: execute directly via `runCodeflowPipeline` and return `CodeflowRunResult` over HTTP (respecting request abort). When running a session draft (`sessionId` + `itemId`), the gateway also appends and broadcasts a new `canvas.upsert` revision so page reloads and "Save result as Artifact" always reflect the latest manual run. For published codeflows, the gateway keeps a bounded server-side LRU cache (100 entries, keyed by `runId` + `userId`) used by `POST /api/codeflows/:group/:slug/save-artifact` — client-posted blocks are never trusted. Switching interactive UI runs to async `CodeflowExecutor` tasks for streaming step progress and remote cancel is a planned enhancement (§6).
- **Crash semantics**: all steps are read-only, so an interrupted run is simply re-run; no step-level persistence.
- **Short-lived persisted `RunResult`**: the results object, view model, and step list are stored in `BlobStore` with lightweight SQLite metadata and a TTL, surviving browser refresh and short restarts.
- **Explicit Save**: a run only updates the preview. Only an explicit **Save result as Artifact** persists the previewed result (view + results + inputs, plus a copy of the code for reference) as a new Artifact version, without re-executing.
- **Snapshot-only Artifacts**: Artifacts use the same payload format, renderer registry, and save path as Canvas items. Provenance records the codeflow slug, inputs, and runId, but an Artifact is never refreshed in place and charts are never reconstructed into codeflows from chat history; refreshable views live in the codeflow itself.
- **Schedules**: `targetType: codeflow` runs a published codeflow with default inputs; completion and failure go through the notification outbox. Post-run actions are a later, schedule-wide feature.

---

## 6. Implementation & Verification Checklist (P3)

1. **`packages/domains/datasource/`** (implemented except where noted):
   - `datasources.yaml` loader, named `:param` SQL compiler, SQL AST guards (`node-sql-parser`), native adapters (`pg`, `mysql2`, `node:sqlite`; planned `vertica-nodejs`), embedded DuckDB 2.0 Parquet writer, per-user slot cache with TTL & immutable Codeflow generations (`gen/<runId>/<stepId>/`; planned: boot sweep / GC), and `extract_dataset_by_sql` tool.
2. **`packages/domains/codeflow/` & Runtime** (implemented):
   - QuickJS deferred-promise host bridge (`quickjs-emscripten`), lexical-aware source transform & version stamping, `nango.{sql, python, mcp}` bindings and pure helpers, shared `runCodeflowPipeline`, `nango.d.ts` prompt declaration, `LocalCodeflowStore` with 10-version `.history/` and `codeflows/` write protection, results assembly (auto layout + template validation), step recorder, static parser, `CodeflowExecutor` (single-flight cancellation + scheduled `targetType: "codeflow"`), drafts as Canvas `codeflow` items, `/api/codeflows/*` routes, and the `codeflow` tool group.
3. **UI integration (`packages/ui`)** (implemented):
   - DataSource list/editor, Canvas `codeflow` card (`CodeflowView` Result / Code / Steps + filter bar + `PublishCodeflowDialog`), dedicated `CodeflowsView` page (group tree, viewer, Run, Save result as Artifact, version history & restore, Edit with AI), and `ScheduleEditor` codeflow target.
4. **Workspace** (implemented): `DATA_ANALYST_AGENT_TEMPLATE` (`data-analyst` reference agent template).
5. **Later**:
   - Async `CodeflowExecutor` mode for interactive `/api/codeflows/run` (streaming step progress + remote cancel).
   - Local filters (`scope: "local"`, `filterBy`).
   - Read-only step graph.
   - **Step result caching**: re-runs after a filter change reuse unchanged step results, keyed by `(source, sql, params)` for SQL and by an input hash for Python, with a short TTL (similar to Hex/Marimo recomputing only affected cells).
   - **Exploration Code Mode tool**: an agent tool that runs ad-hoc JS against the same QuickJS bridges during chat (several queries in one step, only the needed result returned to the model). A working exploration script can be promoted to a codeflow draft without rewriting.
   - Boot-time sweep / TTL GC for stale Parquet `gen/` directories.
   - `nango.tool` for read-only tools, write steps, schedule post-run actions.

### Verification Gate
- **SQL Dialect & Pushdown test**: SQL AST blocks write statements and denied tables; parameterized `nango.sql` executes cleanly against Postgres/MySQL/SQLite and writes immutable Parquet generations.
- **QuickJS Isolation & Lexical test**: codeflow script cannot access `fs`, `fetch`, `process`, or credentials; memory/infinite-loop scripts terminate cleanly with structured errors; embedded Python `import` inside template literals and `{}` inside `meta` strings parse and version-stamp cleanly.
- **Codeflow glue & steps test**: a codeflow with parallel `nango.sql` → JS transform → `nango.python` (table + Plotly chart) → conditional follow-up `nango.sql` → results executes deterministically with **zero LLM calls**, records an accurate step list with edges, and renders both with a template view and with auto layout.
- **Draft & publish test**: create → run (error) → patch → run (success) on a draft needs no approval and writes nothing under `codeflows/`; Save to Codeflows writes the file; generic file tools cannot write `codeflows/`; editing via `fromSlug` warns on a changed base.
- **Completeness & Snapshot test**: all intermediate data (`nango.sql`, `nango.python`, Parquet generations) is 100% complete and never truncated; only the final UI `DataTable` projection slices the first 300 rows while preserving `totalRows`, `truncated`, and full `datasetRef` for full CSV export; a concurrent `CodeflowExecutor` run cancels the prior run; runs never mutate saved Artifacts until an explicit Save.
- **Version test**: first publish writes version 1; each save increments it and archives the previous file; only the 10 most recent previous versions remain; Restore creates a new version; a draft-supplied `version` is ignored.
- **Credentials test**: a codeflow referencing a personal-credential data source fails validation; a scheduled run of a published codeflow uses shared credentials and notifies on completion.
