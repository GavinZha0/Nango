# Lightweight Semantic Layer for Data Sources

> **Scope**: File-first business semantics (entities, dimensions, facts, metrics, relationships, terms, verified queries) mounted on data sources, progressive disclosure to agents, propagation into the Python sandbox and codeflows, safety boundaries, evaluation, and a phased rollout.
> **Status**: Proposed — nothing in this document is implemented. Sections marked "today" describe current behavior.
> **Related Specs**: [Data Sources & Codeflow](./datasources-and-codeflow.md) · [Skills & KB](./skills-and-kb.md) · [Testing Platform](./testing-platform.md) · [HITL Interactions](../02-kernel/hitl-interactions.md) · [Safety Guardrails](../01-architecture/security-and-guardrails.md)

---

## 1. Positioning

A semantic layer sits between the LLM and the database. It translates physical tables, columns, and join keys into governed business concepts so that an agent resolves "net revenue last quarter in East China" to one reviewed definition instead of guessing.

```mermaid
flowchart TB
    U["Developers · Testers · Analysts"] --> A["Agent (chat / codeflow authoring)"]
    A -->|"search_semantics / describe_data_source"| S["Semantic layer<br/>space/semantic/&lt;dataSourceId&gt;/*.yaml"]
    A -->|"extract_dataset_by_sql"| G["SQL AST guards<br/>allow/deny lists · read-only"]
    S -. "guidance only" .-> A
    G --> DB["Data source (native driver)"]
    DB --> P["Parquet + _semantics.json"] --> PY["Python sandbox / codeflow / chart"]
```

| It is | It is not |
|---|---|
| Machine-readable business meaning attached to one data source | A query engine or a new SQL dialect (until the conditional Phase 4) |
| Human-owned, reviewable YAML files in the shared workspace | An LLM-generated catalog accepted without review |
| Guidance that steers SQL generation and downstream analysis | An access-control layer — permissions stay in `datasources.yaml` and the SQL guards |

Industry semantic layers also carry row- and column-level access policies. Nango deliberately keeps enforcement in the data source configuration (`readOnly`, `tableAllowlist`, `tableDenylist`) and the SQL AST guards. The semantic layer only *hides its own entries* that touch invisible tables (§9).

### 1.1 Problem (today)

The exploratory path works: the agent inspects a schema, writes SQL, extracts a Parquet dataset, analyzes it in the sandbox, and reports. It lacks knowledge of what the data *means*, so it guesses which table answers a business term and how a metric is calculated. A wrong guess produces SQL that runs and returns a plausible but incorrect number.

| Available today | Missing |
|---|---|
| `datasources.yaml`, table allow/deny lists, SQL AST read-only guards, Parquet cache | Metric definitions, business terms, approved join paths, grain, additivity |
| `describe_data_source`: table names; column name, type, nullability | Database comments, primary and foreign keys, actual enum values |
| PostgreSQL introspection of the `public` schema | Other schemas |
| Skill `scripts-on-db` (human-reviewed SQL) | Parameters, lookup by business term |
| Data source `description` in the system prompt | Room for a full model (capability prompt blocks are capped at 4,000 characters by default) |
| Sandbox `nango.dataset_path()` | Column meaning, units, and time zone inside Python analysis |

### 1.2 Users

| Persona | Primary need |
|---|---|
| Developer | Understand tables, keys, relationships, and column meaning |
| Tester | Reusable, parameterized lookup and verification SQL; golden questions as regression tests |
| Analyst | One governed metric definition from SQL extraction through Python analysis and charts |

## 2. Goals and Non-Goals

**Goals**
- Let an agent resolve a business term or metric to one reviewed definition.
- Mount semantics on the data source so that every agent bound to the source can read them.
- Keep definitions as plain files that humans edit, review, and optionally version with Git.
- Carry meaning past SQL into the Python sandbox and codeflows.
- Stay within the single-process Node daemon: no new service, runtime, or database.
- Degrade cleanly: a data source without semantics behaves exactly as today.

**Non-Goals**
- Vector search, embeddings, or RAG over query history.
- LLM-generated definitions accepted without human review.
- Cross-source logical models. Cross-source analysis stays in DuckDB and the sandbox.
- A separate permission model, materialization, or caching layer.
- Embedding an external semantic engine (Cube, MetricFlow, WrenAI); teams that run one connect it through [MCP Hub](../03-protocols/mcp-hub.md).

## 3. Design Principles

1. **Human-owned definitions.** Agents may draft; only a human approves a write.
2. **One governed answer per concept.** Duplicate metric, dimension, or synonym names within a data source are load errors.
3. **Progressive disclosure.** Names in the prompt, definitions on demand.
4. **Guidance, not enforcement.** Semantics steer SQL generation; the existing SQL guards remain the only security control.
5. **Industry-aligned vocabulary.** Concepts mirror Snowflake Semantic Views and Apache Ossie (dimensions, time dimensions, facts, metrics, relationships, synonyms, verified queries) so future import/export maps almost one-to-one. Key casing follows Nango's camelCase YAML.
6. **Measure before adding machinery.** Deterministic SQL compilation is built only if evaluation shows it is needed.

## 4. Binding to Data Sources

Semantics are mounted on a data source structurally, by directory:

```
~/Nango/space/semantic/
  prod_pg/                 # data source id from datasources.yaml
    orders.yaml            # one business domain
    support.yaml
  analytics_mysql/
    targets.yaml
```

| Rule | Behavior |
|---|---|
| Binding key | The directory name is the data source `id`. No `dataSource` field exists in the file. |
| Domain id | The file stem; the fully qualified model id is `<dataSourceId>/<domain>`. |
| Agent access | Any agent whose `dataSources` binding includes the source automatically sees all its domains. No new agent field. |
| Separate files, not inline in `datasources.yaml` | Connection settings stay small and stable in `config/`; semantics are larger, change more often, are split by domain, and are reviewed independently. |
| Data source deleted or `id` changed | The directory is kept and reported as an orphan in `WorkspaceSnapshot.errors`; the delete confirmation mentions it. Definitions are human work and are never deleted implicitly. |
| Editing rights | Equal-rights shared asset, like data sources themselves: any authenticated user may edit through the UI; agents may only propose (§7.5). |

In the UI the semantics appear on the data source management page (§10), so the source and its meaning are managed together.

## 5. File Format

```yaml
name: Orders and revenue
description: Orders, customers, refunds. Amounts in CNY, timezone Asia/Shanghai.

tables:
  - name: orders
    description: Order header table
    grain: One row per order
    primaryKey: [id]
    defaultFilters: ["is_test = false"]
    dimensions:
      - name: status
        description: Order lifecycle state
        values: { P: Paid, R: Refunded, C: Cancelled }
      - name: channel
        synonyms: [渠道, 销售渠道]
    timeDimensions:
      - name: paid_at
        timezone: Asia/Shanghai
    facts:
      - name: amt_ttl
        description: Order total including tax
        unit: CNY
        synonyms: [订单金额, GMV]
  - name: customers
    grain: One row per customer
    primaryKey: [id]
    dimensions:
      - name: region
        synonyms: [大区, 区域]

relationships:
  - { from: orders.customer_id, to: customers.id, type: many_to_one }

metrics:
  - name: net_revenue
    synonyms: [净收入, 净营收]
    description: Paid order amount minus refunds, excluding test orders
    table: orders
    expr: SUM(amt_ttl - refund_amt)
    filters: ["status = 'P'"]
    timeDimension: paid_at
    unit: CNY
  - name: paying_customers
    synonyms: [付费客户数]
    table: orders
    expr: COUNT(DISTINCT customer_id)
    filters: ["status = 'P'"]
    timeDimension: paid_at
    additive: false

terms:
  - term: 活跃客户
    definition: A customer with a paid order in the last 90 days
    tables: [orders]

rules:
  - Report money in units of ten thousand CNY unless asked otherwise.

verifiedQueries:
  - name: net_revenue_by_region
    question: Net revenue by region for a period
    params:
      start: { type: date }
      end: { type: date }
    sql: |
      SELECT c.region, SUM(o.amt_ttl - o.refund_amt) AS net_revenue
      FROM orders o JOIN customers c ON o.customer_id = c.id
      WHERE o.is_test = false AND o.status = 'P'
        AND o.paid_at >= :start AND o.paid_at < :end
      GROUP BY c.region
```

Only `name` is required, so a model can start with a few terms.

| Key | Meaning |
|---|---|
| `tables[]` | Business meaning, `grain`, `primaryKey`, `defaultFilters` |
| `tables[].dimensions[]` | Columns used to group or filter: description, synonyms, enum `values` |
| `tables[].timeDimensions[]` | Time columns with `timezone` |
| `tables[].facts[]` | Row-level numeric columns: description, `unit`, synonyms |
| `relationships[]` | Approved join paths and cardinality (`many_to_one`, `one_to_one`, `one_to_many`) |
| `metrics[]` | Named aggregate over one base table with mandatory `filters`, `timeDimension`, `unit`, and `additive` (default `true`; `false` for ratios and distinct counts, which must not be summed across groups) |
| `terms[]` | Glossary entries; `tables` controls visibility (§9) |
| `rules[]` | Short free-text conventions |
| `verifiedQueries[]` | Human-confirmed, optionally parameterized SQL in the source dialect; `name` is unique per data source |

Dimension, time dimension, and fact `name` values are physical column names. Columns not listed remain visible through schema introspection; listing is only needed to add meaning. A table's `defaultFilters` apply to every query on it; a metric's `filters` are added on top.

Verified query parameters use named `:param` binding, the same syntax as the planned codeflow `nango.sql`. Supported `type` values: `string`, `number`, `date`, `timestamp`, `boolean`, and `string[]`/`number[]` for `IN` lists. Values are always bound by the driver, never interpolated.

## 6. Agent Interaction

```mermaid
flowchart LR
    Q["User question"] --> P["Prompt index<br/>domains + metric and query names"]
    P --> S["search_semantics"]
    S --> D["describe_data_source<br/>(enriched, optional column values)"]
    D --> E["extract_dataset_by_sql<br/>(sql or verifiedQuery + params)"]
    E --> R["run_code → answer with provenance"]
```

### 6.1 Prompt Index
A `datasource.semantics` block lists, per bound source, each domain's name, short description, metric names, and verified query names, and instructs the agent to look up definitions before computing a business metric. It is mounted only when a bound source has semantics. On overflow it truncates with a hint to use `search_semantics`.

### 6.2 `search_semantics(dataSourceId, query?)`
The only new read tool. Read-only, `riskLevel: "low"`.
- Matches `query` case-insensitively against names, synonyms, terms, questions, and descriptions. A name or synonym also matches when it appears inside the query, which works for Chinese text without tokenization.
- Without `query`, returns the domain overview.
- Returns matching metrics, terms, verified queries, and the related table notes, default filters, relationships, and rules, within a fixed result budget.

### 6.3 Enriched `describe_data_source`
- For a given table, merges database comments and keys with the YAML notes. YAML wins when both describe the same item.
- New optional `columnValues: string[]`: for each listed column, returns the distinct-value count and, when it is at most 50, the values with row counts. This grants no new access — the agent could already `SELECT DISTINCT` any visible column — but it is bounded and cheap, and actual values (for example `'P'` instead of `'paid'`) are a major accuracy factor. Results appear only in the tool result, never in the system prompt.

### 6.4 Extraction by Verified Query
`extract_dataset_by_sql` gains two optional inputs; exactly one of `sql` or `verifiedQuery` is required:
- `verifiedQuery: "<domain>/<name>"` — the daemon loads the reviewed SQL from the file, so provenance cannot be forged by the agent.
- `params: Record<string, unknown>` — validated against the declared types, then bound by the native driver. Also accepted with free `sql` containing `:param` placeholders.

The same SQL AST guards apply to verified SQL as to agent SQL. Verified queries may later replace `scripts-on-db` for data-source-bound SQL; both coexist for now.

### 6.5 Source Precedence and Provenance
The agent follows: verified query → metric definition → table notes → inference from schema. The answer states whether the calculation came from a semantic definition (naming it) or was inferred, and asks the user when a term is ambiguous.

### 6.6 Proposing Changes
`propose_semantic_change(dataSourceId, domain, yaml, reason)` — `isWrite: true`, `riskLevel: "high"`. The daemon validates the proposed file (§8), then opens a persisted HITL approval showing the diff. Only on approval does the daemon write the file; the agent never writes `space/semantic/` directly. Typical trigger: the user corrects a number in chat, and the agent proposes a new or fixed verified query or metric.

## 7. Downstream Propagation

### 7.1 Dataset Semantics Sidecar
Each extraction writes `_semantics.json` next to `part-001.parquet`:

```json
{
  "dataSourceId": "prod_pg",
  "source": { "kind": "verifiedQuery", "ref": "orders/net_revenue_by_region", "hash": "sha256:…" },
  "params": { "start": "2026-10-01", "end": "2027-01-01" },
  "columns": {
    "region": { "description": "Sales region", "synonyms": ["大区"] },
    "net_revenue": { "metric": "net_revenue", "unit": "CNY", "additive": true }
  },
  "rules": ["Report money in units of ten thousand CNY unless asked otherwise."]
}
```

- `source.kind` is `verifiedQuery` or `sql`; `hash` is the SHA-256 of the defining YAML entry.
- For free SQL, column notes are best effort: output columns that are direct column references map to their dimension/fact notes, and an alias equal to a metric name maps to that metric. Computed columns otherwise carry no notes.
- The sidecar never contains sample rows or credentials.

The sandbox preamble gains `nango.semantics(name)`, returning the parsed sidecar (or `None`), so Python analysis knows units, time zones, enum meanings, and additivity.

### 7.2 Codeflow Provenance (with the planned Codeflow engine)
- `nango.sql(source, { verifiedQuery: "orders/net_revenue_by_region" }, params)` is accepted alongside raw SQL.
- The lineage step records the semantic ref and hash. `ArtifactSnapshot` stores the hashes it used.
- When a referenced definition's hash changes, the codeflow and its snapshots are flagged "definition changed since snapshot" in the UI. Nothing re-runs automatically.

## 8. Loading and Validation

| Concern | Design |
|---|---|
| Schema | Zod schema in `packages/shared`; unknown keys rejected |
| Loading | `loadWorkspaceSnapshot` reads `semantic/<dataSourceId>/*.yaml`; the existing watcher hot-reloads it |
| Errors | An invalid file is skipped and reported in `WorkspaceSnapshot.errors`; an orphan directory is reported as an error too |
| Static checks | Names and synonyms unique per data source; relationship endpoints reference listed tables; `expr`, `filters`, `defaultFilters`, and verified SQL parse in the source dialect; every `:param` in verified SQL is declared and vice versa |
| Drift check | On demand (with connection test): referenced tables and columns still exist; mismatches are warnings |

## 9. Security Boundaries

- **Write protection**: `space/semantic/` joins `config/`, `agents/`, and `skills/` in Layer 1 `writeProtectedPaths`. Agents change semantics only through `propose_semantic_change` and human approval.
- **Binding**: `search_semantics` and `propose_semantic_change` are covered by the `sql-hard` guard, like the other data source tools; an agent sees only semantics of sources it is bound to.
- **Table visibility**: entries touching a table hidden by the source's allow/deny lists are omitted from tool results, the prompt index, and sidecars:
  - table notes, and relationships with either side hidden;
  - metrics and verified queries whose SQL fails `validateSqlAgainstPolicy`;
  - terms listing a hidden table in `tables`.
- **Free-text limit**: `description`, `rules`, and `definition` cannot be filtered reliably. Authors must not put restricted information in them.
- **Database comments and column values** are external data. They appear only in tool results, never in the system prompt.
- **Parameters** are always driver-bound; verified SQL is never string-interpolated.
- **Secrets**: semantic files and sidecars never contain credentials or sample rows.
- **No new execution path**: all SQL still passes the existing guards. Semantics never grant access.

## 10. UI

The data source management page (`DataSourceEditor`) gains a **Semantics** tab:

| Element | Behavior |
|---|---|
| Domain list | Files under `semantic/<dataSourceId>/`, with metric and verified query counts and validation status |
| Create | Collect `Name`; the domain file stem is generated as a unique slug |
| Editor | YAML editor with Zod validation errors and static-check warnings inline; `Save` / `Cancel` |
| Delete | Shared `DeleteConfirmDialog` |
| Check drift | Runs the drift check with the connection test and lists warnings |
| Data source list | Badge showing the number of semantic domains |
| Proposals | Agent proposals arrive as HITL approvals with a diff; approval writes the file |

## 11. Code Impact

| Area | Change |
|---|---|
| `packages/shared/src/workspace.ts` | `SemanticModelSchema`; `semanticModels` on `WorkspaceSnapshot` |
| `packages/runtime/src/workspace/` | Loader for `semantic/<dataSourceId>/`, orphan detection, scaffold directory, write protection in `watcher.ts` |
| `packages/runtime/src/gateway/routes/` | CRUD routes for semantic files under a data source; drift check |
| `packages/domains/datasource/src/` | New `semantic.ts` (visibility filtering, search, checks, sidecar); `search_semantics`, `propose_semantic_change`, `columnValues`, `verifiedQuery` and `params` in `provider.ts`; guards in `guard.ts`; introspection in `drivers.ts` |
| `packages/domains/sandbox/src/` | `nango.semantics(name)` in the Pyodide and container preambles |
| `packages/runtime/src/create-runtime.ts` | Pass `getSemanticModels` to the provider |
| `packages/domains/codeflow` (planned) | Verified query refs in `nango.sql`, lineage hash, snapshot staleness flag |
| `packages/ui` | Semantics tab, list badge |

## 12. Rollout

| Phase | Deliverable | Exit criterion |
|---|---|---|
| **0. Baseline** (no code) | One domain written as a Skill: `SKILL.md` as router, `references/` for metrics and caveats, `scripts/` for reviewed SQL. 20–30 golden questions | Baseline accuracy, with each failure classified: missing definition, wrong table, wrong value, or wrong SQL |
| **1. Metadata** | Comments, primary and foreign keys, non-`public` PostgreSQL schemas, `columnValues` | Re-run of the golden questions |
| **2. Core** | File format, directory binding, loader, prompt index, `search_semantics`, `verifiedQuery` + `params`, security boundaries | Accuracy improves over Phase 1; no restricted entry is exposed |
| **2b. Propagation** | `_semantics.json` sidecar, `nango.semantics()`; codeflow refs once the Codeflow engine exists | Python analysis uses declared units and time zones without restating them |
| **3. Maintenance** | Semantics tab, drift warnings, `propose_semantic_change` with HITL approval, golden questions in Agent Eval | Definitions stay current; corrections become verified queries; regressions are caught before release |
| **4. Compilation** (conditional) | `query_metric(metrics, dimensions, timeGrain, filters)` | Built only if SQL errors persist when definitions are complete |
| **5. Interchange** (deferred) | Apache Ossie import/export once a stable spec exists | Round-trip of one domain without loss |

**Phase 1 notes**: PostgreSQL uses `col_description` / `obj_description` and `pg_constraint`; MySQL and MariaDB use `information_schema` comments and `KEY_COLUMN_USAGE`; SQLite uses `PRAGMA table_info` and `foreign_key_list` and has no comments. Schema-qualified names require table visibility to match both qualified and unqualified forms, as the SQL policy already does.

**Phase 4 approach**: first evaluate the [Malloy](https://github.com/malloydata/malloy) npm compiler (MIT, in-process, DuckDB and PostgreSQL support): generate a Malloy model from the YAML, compile metric requests to dialect SQL, and pass the result through the same guards. Users never author Malloy. If its MySQL or SQLite support is insufficient, fall back to a built-in compiler limited to one base table plus `many_to_one` relationships; anything else, including fan-out joins, is rejected rather than approximated. Each supported dialect needs its own time-grain handling.

**Phase 5 notes**: imported models are untrusted content and require human review before they are saved.

## 13. Evaluation

Golden questions live with the [testing platform](./testing-platform.md) Agent Eval tier once it exists; until then they are a manually run list. Each question records a reviewed SQL statement. Compare **result values**, not SQL text, against a fixed Parquet snapshot so expected answers do not drift. Run the set before and after each phase and on every semantic file change. Testers own the question set alongside analysts.

## 14. Industry Survey and Alternatives

| Solution | Model / interface | Assessment for Nango |
|---|---|---|
| [Malloy](https://github.com/malloydata/malloy) | `.malloy` language; npm compiler; optional Publisher with REST and MCP | Only in-process Node candidate; Phase 4 compiler backend, not an authoring format |
| [Cube Core](https://github.com/cube-js/cube) | YAML/JS data model; SQL, REST, GraphQL APIs | Strong governed API, but a separate server; connect through MCP Hub if a team runs it |
| [dbt MetricFlow](https://github.com/dbt-labs/metricflow) | dbt semantic models; Python | Requires a dbt project and Python; borrow concepts only |
| [WrenAI](https://github.com/Canner/WrenAI) | MDL YAML; Rust engine with Python bindings; MCP | Good reference for retrieval, dry-run validation, and confirmed NL–SQL pairs; Python/Rust stack |
| [Vanna](https://github.com/vanna-ai/vanna) / [boring-semantic-layer](https://github.com/boringdata/boring-semantic-layer) | Python RAG / Python Ibis | Python stack beside the Node daemon |
| [Snowflake Semantic Views](https://docs.snowflake.com/en/user-guide/views-semantic/semantic-view-yaml-spec), [Databricks Metric Views](https://docs.databricks.com/aws/en/uc-semantics/metric-views), [Looker](https://cloud.google.com/looker/docs/conversational-analytics-overview) | Managed, warehouse-native | Not local runtimes; vocabulary (synonyms, relationships, verified queries) adopted here |
| [Apache Ossie](https://github.com/apache/ossie) (formerly OSI) | JSON/YAML interchange spec, 0.3.0.dev | Phase 5 import/export target once stable |
| Skills / KB only | Markdown and reviewed SQL | Right first step (Phase 0), but no validation, visibility filtering, structured lookup, or propagation |
| RAG over query history | Embeddings | Not adopted; see evidence below |

**Evidence** (self-reported or vendor results, not reproduced here):
- [Anthropic](https://claude.com/resources/articles/how-anthropic-enables-self-service-data-analytics-with-claude): curated skills raised analytics accuracy from at most 21% to above 95%; raw access to historical SQL changed it by under one point; LLM-generated metric definitions were net-negative.
- [dbt benchmark](https://docs.getdbt.com/blog/semantic-layer-vs-text-to-sql-2026): on modeled questions, semantic-layer accuracy was 98–100% against 84–90% for text-to-SQL, on a small question set.
- [data.world](https://arxiv.org/html/2405.11706): GPT-4 zero-shot 16.7%, 54.2% with a knowledge-graph representation, 72.55% with ontology checks and repair, on one enterprise benchmark.
- [OpenAI](https://openai.com/index/inside-our-in-house-data-agent/): layered context, human annotations, saved corrections, and golden-SQL evaluation.
- [Spider 2.0](https://spider2-sql.github.io/) and [BIRD](https://bird-bench.github.io/): enterprise schemas and real column values remain the hard part of text-to-SQL.

## 15. Open Questions

1. Does a large domain need a folder of files instead of one file?
2. Should `propose_semantic_change` support patch-style edits for large files, or always submit the whole file?
3. Should the sidecar carry a compact copy of relevant metric definitions so Python code can reason about filters, not just units?
