# Data Sources, DuckDB/Parquet Cache & Code-Mode Deterministic Workflow

> **Scope**: Multi-source database adapters (`postgres`, `mysql`, `mariadb`, `sqlite`; planned `vertica`), embedded DuckDB 2.0 + immutable Parquet generation caching (`packages/domains/datasource`), and deterministic **Code-as-Workflow** execution inside a QuickJS WASM sandbox with host-mediated primitives (`nango.sql`, `nango.python`, `nango.mcp`, `nango.chart`), automatic DAG lineage visualization, async cancellable refresh, and explicit snapshots (planned `packages/domains/workflow`).  
> **Status**: Implemented — `datasources.yaml`, native drivers (`pg`, `mysql2`, `node:sqlite`), SQL AST guards, embedded DuckDB 2.0 → Parquet per-user slot cache, tools `describe_data_source` / `extract_dataset_by_sql` / `run_skill_sql_on_db`, DataSource UI. Planned — Vertica, immutable workflow generations & GC, `TableData` contract, the entire Code-Mode Workflow engine (`packages/domains/workflow`, `nango.*` bridges, lineage, authoring tools, Refresh/Snapshot UI).  
> **Related Specs**: [Local Tools, SSH & Sandbox](./local-tools-ssh-sandbox.md) · [Credentials & Auth](../01-architecture/credentials-and-auth.md) · [Safety Guardrails](../01-architecture/security-and-guardrails.md)

---

## 1. Architecture Overview

Nango separates **exploration** (LLM writes SQL/Python and authors a workflow file) from **deterministic execution** (the workflow engine re-runs with zero LLM calls whenever the user adjusts filters, clicks Refresh, or fires a Schedule).

Instead of forcing every 3-line data-glue transform (date formatting, precision rounding, enum mapping, conditional follow-up queries) into rigid JSON DAG nodes, V2 adopts **Code-Mode Deterministic Workflows**: each workflow is a readable `~/Nango/space/workflows/<name>.workflow.js` file executed inside a zero-I/O **QuickJS WASM** sandbox (reusing the same QuickJS engine used by the testing platform) that interacts with external systems exclusively through typed host primitives.

```mermaid
flowchart TD
    File["~/Nango/space/workflows/*.workflow.js<br/>(export meta.inputs + async run(inputs, nango))"] --> Static["Static Parser<br/>(Filter UI Schema + Static Preview Graph)"]
    File --> Exec["WorkflowExecutor (Kernel Executor)<br/>Async Cancellable Task + Single-Flight per Artifact"]

    Exec --> QJS["QuickJS WASM Orchestrator<br/>(Zero FS / Zero Net / Zero Secrets / Memory & Step Cap)"]
    QJS -->|"nango.sql(src, sql, params)"| DS["DataSource Service<br/>Native Driver Pushdown + SQL AST Policy<br/>→ DuckDB 2.0 Parquet Generation"]
    QJS -->|"nango.python({ datasets, code })"| SBX["Offline Sandbox (Pyodide / Container)<br/>Read-Only ./tmp/data/<alias>/"]
    QJS -->|"nango.mcp(tool, args)"| MCP["MCP Hub (Read-Only / SecurityGateway)"]
    QJS -->|"nango.chart({ data, optionTemplate })"| Chart["Chart Validator<br/>(Completeness Check + ECharts Payload)"]

    DS & SBX & MCP & Chart --> Lineage["Auto Lineage Recorder<br/>(Dynamic DAG Graph + RunResult)"]
    Lineage --> Preview["UI Live Preview"]
    Preview -->|"Explicit User Click: Save Snapshot"| Snap["ArtifactSnapshot"]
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
- **Immutable Workflow Generations (Planned, `~/Nango/data/cache/datasource/gen/<runId>/<stepId>/`)**:
  - Every workflow run writes to an immutable generation directory so concurrent refreshes or in-flight sandbox readers can never observe overwritten files. Saved Workflows and `ArtifactSnapshot`s are equal-rights shared team assets.
- **Bounded Disk Lifecycle (Planned)**: Boot-time sweep removes orphaned `.tmp-*` and stale generations; lazy TTL GC keeps disk usage bounded without a heavy background daemon.

### 2.4 DataSource Agent Tools
Mounted only for data sources bound to the agent (`dataSources: [...]`), whose summaries are injected under `## Available Data Sources`.
- `describe_data_source`: Inspect tables/columns of a bound source.
- `extract_dataset_by_sql(dataSourceId, sql, datasetName?, previewLimit?, forceRefresh?)`: Validates single-statement read-only SQL via the `sql-hard` / `sql-policy` guards, writes Parquet (defaulting `datasetName` to `<dataSourceId>_<sha256(sql)[0..8]>`), and returns the resolved `datasetName` plus a bounded preview (`columns`, `totalRows`, `returnedRows` — default 10 / max 200, `rows`, `truncated`, `cacheHit`, `replacedPrior`, and virtual mount path `./tmp/data/<datasetName>/`).
- `run_skill_sql_on_db`: Reads reviewed `.sql` from `~/Nango/space/skills/` and reuses the exact same extraction service (see [skills-and-kb.md](./skills-and-kb.md)).

---

## 3. Unified Data Contract: `TableData` vs. `PreviewData` (Planned)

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
1. **Strict Separation**: `PreviewData` (returned to Chat LLMs) is **never** bindable to `nango.chart()` or downstream `nango.python()` inputs—preventing truncated 5-row previews from being plotted as complete data.
2. **Handle Bypass (Resolves V1 RV-6)**: Chat chart tools return only a lightweight handle + summary to LLM history; the UI fetches the complete chart payload from the daemon by handle.
3. **Explicit Budgets**:
   - LLM preview: default 10 rows (max 200 rows) today; planned 50 KB byte cap.
   - Workflow inline table: ≤ 1,000 rows and ≤ 1 MB (larger tables automatically use `storage: "dataset"` Parquet).
   - Python `nango.emit(values)`: ≤ 64 KB structured JSON; large tables written directly to Parquet in the run's output staging dir and promoted by the host into `TableData`.

---

## 4. Code-Mode Deterministic Workflow (`packages/domains/workflow`, Planned)

> Not implemented yet: no workflow package, executor, tools, or UI exist. The kernel routes `strategy: "workflow"` tasks (and schedules with `targetType: workflow`) to a `workflow` executor, but none is registered, so such tasks fail with `No executor registered`. The QuickJS engine (`runQuickJsScript` in `packages/domains/sandbox/src/quickjs.ts`) is available for reuse.

### 4.1 File Format (`~/Nango/space/workflows/<slug>.workflow.js`)
Every workflow file exports a static `meta` object (parsed without executing `run()` to render UI Filter controls) and an `async function run(inputs, nango)`:

```js
export const meta = {
  title: "Q3 Revenue & Anomaly Breakdown",
  description: "Cross-source revenue vs target with anomaly ticket lookup",
  inputs: {
    startDate: { type: "date", label: "Start Date", default: "2026-07-01" },
    region: { type: "enum", label: "Region", options: ["US", "EU", "APAC"], default: "US" },
  },
};

export async function run(inputs, nango) {
  // Parallel extraction via native Promise.all
  const [orders, targets] = await Promise.all([
    nango.sql("prod_pg", "SELECT day, amount, status FROM orders WHERE day >= :start AND region = :region", {
      start: inputs.startDate,
      region: inputs.region,
    }),
    nango.sql("analytics_mysql", "SELECT month, target FROM targets WHERE region = :region", {
      region: inputs.region,
    }),
  ]);

  // Inline glue transforms: date alignment, precision rounding, enum mapping (zero extra nodes)
  const statusLabels = { P: "Paid", R: "Refunded" };
  const summary = orders.rows?.map((r) => ({
    day: String(r.day).slice(0, 10),
    amount: Math.round(Number(r.amount) * 100) / 100,
    status: statusLabels[r.status] ?? r.status,
  }));

  // Heavy analytics delegated to offline Pyodide / Container Sandbox via zero-copy Parquet ref
  const analysis = await nango.python({
    datasets: { orders, targets },
    params: { region: inputs.region },
    code: `
import duckdb
df = duckdb.sql("SELECT ... FROM read_parquet('./tmp/data/orders/*.parquet')").df()
nango.emit(data=df, values={"anomaly_ids": df[df["z_score"] > 3]["id"].tolist()})
    `,
  });

  // Natural conditional follow-up query (deterministic, zero LLM calls)
  let tickets = null;
  if (analysis.values.anomaly_ids.length > 0) {
    tickets = await nango.sql("prod_pg", "SELECT id, title FROM tickets WHERE id IN (:ids)", {
      ids: analysis.values.anomaly_ids,
    });
  }

  return nango.chart({
    data: analysis.data,
    extra: { summary, ticketCount: tickets?.rowCount ?? 0 },
    optionTemplate: { /* ECharts option template bound to data */ },
  });
}
```

### 4.2 Host-Mediated QuickJS API (`nango.*`)
The QuickJS WASM runtime runs with **zero filesystem, zero network, zero env/secrets, strict memory ceiling (e.g. 64 MB), and interrupt timeout**. All external work crosses four typed host bridges:

| Primitive | Underlying Host Service | Governance & Guarantees |
|---|---|---|
| `nango.sql(source, sql, params)` | `DataSourceService` | Named `:param` binding, SQL AST read-only check, native pushdown, returns `TableData` (inline or immutable Parquet `datasetRef`) |
| `nango.python({ datasets, params, code })` | `SandboxService` | Offline Pyodide/Container, injects `nango` preamble (`read_table`, `dataset_path`, `emit`), static scan + zero network, returns `{ data: TableData, values }` |
| `nango.mcp(toolName, args)` | `McpHubToolProvider` | Gated by `SecurityGateway` (read-only / `requiresApproval: false` tools only during unattended refresh), returns structured JSON |
| `nango.chart({ data, optionTemplate })` | `ChartAssembler` | Verifies `data.complete === true`, checks 1 MB option budget, separates data model from ECharts template |

### 4.3 Automatic DAG Graph Generation (Static + Dynamic Lineage)
Users still get a rich visual Workflow Graph without hand-authoring JSON edges:
1. **Dynamic Execution Graph (Authoritative)**: Every `nango.sql` / `nango.python` / `nango.mcp` / `nango.chart` call automatically registers a `WorkflowStepRecord` (`stepId`, `kind`, `label`, `inputRefs[]`, `outputRef`, `rowCount`, `durationMs`, `status`). Passing `orders` into `nango.python({ datasets: { orders } })` automatically creates the directed edge `step_sql_1 → step_py_1`.
2. **Static Preview Graph (Edit Time)**: A lightweight JS AST scan extracts `meta.inputs` and `nango.*` call sites before running so the UI can preview the topology immediately.

### 4.4 Agent Authoring Tools
Instead of fragile chat-history lineage guessing, Data Agents author workflows directly using 4 first-class tools:
- `create_workflow(slug, code)` — Validates `meta.inputs` + static AST checks and writes `~/Nango/space/workflows/<slug>.workflow.js`.
- `patch_workflow(slug, patch)` — Updates an existing workflow cleanly.
- `validate_workflow(slug)` — Runs static checks (QuickJS syntax, `meta.inputs` schema, referenced data sources exist, SQL AST check, Python static scan) without executing external queries.
- `test_run_workflow(slug, inputs)` — Runs the workflow via `WorkflowExecutor` and returns bounded diagnostics, lineage summary, and preview handle.

---

## 5. Async Refresh, Cancellation & Explicit Snapshot Semantics (Planned, Resolves RV-7 & RV-8)

- **Async Kernel Task Execution**: Clicking **Refresh** or applying new Filter values submits a micro-kernel `task` (`executorKind: "workflow"`), immediately returning `runId` and streaming step progress via `CanonicalEvent` over WebSocket.
- **Single-Flight Cancellation**: Starting a new Refresh/Apply on the same Artifact automatically calls `kernel.cancelTask(previousRunId)`, propagating `AbortSignal` to QuickJS, active SQL queries, and sandbox child processes.
- **Short-Lived Persisted `RunResult`**: Completed refresh outputs are stored in `BlobStore` + lightweight SQLite metadata with TTL (surviving browser refresh and short restarts—no volatile in-memory map).
- **Explicit Save Snapshot**: `Refresh` **only updates the live preview** and never overwrites saved history. Only when the user explicitly clicks **Save Snapshot** does the daemon persist the exact previewed `RunResult` + `inputs` as a new `ArtifactSnapshot` without re-executing the workflow.

---

## 6. Implementation & Verification Checklist (P3)

1. **`packages/domains/datasource/`** (implemented except where noted):
   - `datasources.yaml` loader, SQL AST guards (`node-sql-parser`), native adapters (`pg`, `mysql2`, `node:sqlite`; planned `vertica-nodejs`), embedded DuckDB 2.0 Parquet writer, per-user slot cache with TTL (planned: immutable generations, boot sweep / GC), and `extract_dataset_by_sql` tool.
2. **`packages/domains/workflow/`** (planned):
   - QuickJS WASM async host bridge (`quickjs-emscripten`), `nango.{sql, python, mcp, chart}` bindings, automatic lineage recorder, static `meta.inputs` + AST preview parser, `WorkflowExecutor` (implementing `Executor`), and the 4 authoring tools (`create_workflow`, `patch_workflow`, `validate_workflow`, `test_run_workflow`).
3. **UI Integration (`packages/ui`)** (planned; only the DataSource list/editor exists today):
   - Filter panel auto-rendered from `meta.inputs`, dynamic DAG lineage graph viewer, async Refresh/Cancel controls, and explicit **Save Snapshot** action.

### Verification Gate
- **SQL Dialect & Pushdown test**: SQL AST blocks write statements and denied tables; parameterized `nango.sql` executes cleanly against Postgres/MySQL and writes immutable Parquet generation.
- **QuickJS Isolation test**: Workflow script cannot access `fs`, `fetch`, `process`, or credentials; memory/infinite-loop scripts terminate cleanly with structured errors.
- **Code-Mode Glue & Lineage test**: Workflow with parallel `nango.sql` → JS date/enum transform → `nango.python` → conditional follow-up `nango.sql` → `nango.chart` executes deterministically with **zero LLM calls** and produces an accurate DAG lineage graph.
- **Completeness & Snapshot test**: Binding truncated `PreviewData` to `nango.chart()` fails closed; concurrent Refresh cancels prior run; Refresh never mutates saved `ArtifactSnapshot` until explicit Save Snapshot.
