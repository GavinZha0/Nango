# File-First Agent Skills & Personal Knowledge Base (LLM Wiki)

> **Scope**: Filesystem layout, progressive disclosure, script execution across heterogeneous targets (Sandbox / SSH / DataSource SQL), Skills over MCP unification, and human+agent collaborative Knowledge Base (LLM Wiki) under `~/NangoSpace/`.  
> **Related Specs**: [Workspace & Storage](../01-architecture/workspace-and-storage.md) · [Safety Guardrails & Approval](../01-architecture/security-and-guardrails.md) · [MCP Hub](../03-protocols/mcp-hub.md)

---

## 1. Shared Philosophy: File-First & Progressive Disclosure

Both **Skills** and **KB** live as plain, Git-friendly, IDE-editable files under `~/NangoSpace/`—completely replacing V1's PostgreSQL tables (`skill`, `skill_file`, `kb_collection`, `kb_page`) and DB import/sync machinery.

| Dimension | Agent Skills (`~/NangoSpace/skills/`) | Personal KB / LLM Wiki (`~/NangoSpace/kb/`) |
|---|---|---|
| **Purpose** | Reusable **procedural playbooks** with references and executable scripts guiding agents to perform specific tasks | Long-lived **declarative knowledge** (architecture notes, domain rules, runbooks, project wiki) accumulated over time |
| **Disclosure Model** | 3-level progressive disclosure (`## Available Skills` → `get_skill` → `list_skill_files` / `get_skill_file`) | 3-level progressive navigation (Collection + folder outline → `list_kb_pages` → `read_kb_page`) |
| **Executable Code** | Yes — `scripts/` routed cleanly to **Sandbox**, **SSH Host**, or **DataSource SQL** | No — pure text/Markdown/CSV/YAML/JSON knowledge |
| **Agent Write Path** | Draft/edit via Co-Editing (`propose_page_edit`); direct disk write to `skills/` gated by `SecurityGateway` | **Agent-assisted accumulation**: Co-Editing diff + approval-gated `write_kb_page` (unlike V1's strict read-only KB) |
| **Retrieval Strategy** | Metadata routing in prompt (zero vector DB) | Structural folder navigation + optional lightweight FTS5/filename grep (zero vector DB) |
| **External Federation** | Unified with **Skills over MCP** (`io.modelcontextprotocol/skills`) | External RAG systems (e.g. RagFlow) connect as MCP tools, separate from local KB |

---

## 2. Filesystem Layout & Atomic Snapshot Reload

```text
~/NangoSpace/
├── skills/
│   └── <skill-name>/
│       ├── SKILL.md                  # Required: YAML frontmatter + Markdown procedure
│       ├── references/               # Optional: schemas, output formats, examples
│       ├── scripts/                  # Optional: executable scripts (only folder allowed to run)
│       │   ├── analyze.py            # Default target: Sandbox
│       │   ├── probe.sh              # Declared in scripts-on-ssh: SSH Host
│       │   └── reports/sales.sql     # Declared in scripts-on-db: DataSource SQL
│       └── assets/                   # Optional: templates, static helpers
└── kb/
    └── <kb-id>/
        ├── INDEX.md                  # Frontmatter (name, description, version, enabled) + overview (README.md fallback)
        ├── _sources/                 # Optional: immutable raw materials (read-only for agents)
        ├── assets/                   # Optional: images/diagrams rendered inline in Markdown
        ├── architecture/
        │   ├── auth-flow.md          # Optional YAML frontmatter `description` (Level-3 hint)
        │   └── storage.md
        └── runbooks/
            └── incident-checklist.md
```

- **Single Source of Truth**: `WorkspaceManager` watches `~/NangoSpace/` (`fs.watch` + 150ms debounce) and atomically replaces the lightweight in-memory metadata snapshot (names, descriptions, derived folder counts, declared script paths). File bodies are **read on demand** from disk when a tool is invoked—never loaded wholesale into RAM or prompt context.
- **No Derived Index Drift**: KB folder outlines and Skill folder summaries are computed directly from the directory tree on snapshot load. Renaming or deleting a file in VS Code, Obsidian, or Git immediately updates what agents see.

---

## 3. Agent Skills: Progressive Disclosure & Multi-Target Script Execution

### 3.1 `SKILL.md` Frontmatter Contract
Parsed with the standard YAML parser (`yaml`), supporting Anthropic/Claude Skills conventions plus Nango's multi-target script declarations:

```yaml
---
name: prod-db-health
description: Inspect production PostgreSQL health and Linux host metrics. Use when diagnosing latency or disk pressure.
version: 1.2.0
scripts-on-ssh:
  - probe-host.sh
  - lib/disk-check.py
scripts-on-db:
  - reports/slow-queries.sql
---
```

- **Canonical ID**: The directory name under `~/Nango/space/skills/<id>/` is the canonical skill `id` so file paths, lookups, and conflict-renamed imports never diverge.
- **`name`**: Display name or kebab-case slug, defaults to folder name.
- **`version`**: Top-level `version` or nested `metadata.version` (Agent Skills spec), defaults to `1.0.0`.
- **`description`**: Level-1 routing signal injected into `## Available Skills` (≤ 2048 chars).
- **`scripts-on-ssh`**: Relative paths under `scripts/` (`.sh` or `.py`) explicitly authorized to run on a bound SSH host.
- **`scripts-on-db`**: Relative paths under `scripts/` (`.sql`) explicitly authorized to run against a bound DataSource.
- **Validation**: Every helper file read/write is confined to the skill directory via symlink-safe path jail; binary files are detected via NUL-byte heuristic and refused as text in `get_skill_file`.

### 3.2 Progressive Disclosure Tools
When an agent binds skills (`agents/*.md` → `skills: [...]`), only `id: description` lines are injected into the system prompt:

| Tool | Disclosure Level | Behavior |
|---|---|---|
| `get_skill(name)` | Level 2 | Returns full `SKILL.md` + top-level folder summary (`[{ folder, count }]`) + inline `files` list when total files ≤ 20 + declared script targets |
| `list_skill_files(name, folder?, query?)` | Level 3 (index) | Lists relative file paths (optional folder prefix and substring filter, capped at 200 results) |
| `get_skill_file(name, path)` | Level 3 (body) | Reads a UTF-8 helper file (strictly jailed to the skill dir; capped at `max_file_bytes`, default 512 KB) |

**Clean Failure Envelopes (V1 Invariant Preserved)**: Errors state only the reason (`No skill named "..." is available`, `File not found: ...`)—never leaking unbound skills or directory listings.

### 3.3 Multi-Target Script Dispatch Architecture

```mermaid
flowchart TD
    Agent["Built-in Agent"] --> Check{"Target Declaration in SKILL.md"}

    Check -->|"Default: scripts/*.py, *.sh<br/>(not in ssh/db lists)"| T1["run_skill_script"]
    Check -->|"Declared in scripts-on-ssh<br/>(requires bound SSH host)"| T2["run_skill_script_on_ssh"]
    Check -->|"Declared in scripts-on-db<br/>(requires bound DataSource)"| T3["run_skill_sql_script"]

    T1 --> Sbx["Offline Sandbox<br/>(Pyodide WASM / Container)<br/>Read-only Parquet datasets"]
    T2 --> SSH["Bound SSH Host<br/>Stream bytes via stdin<br/>LLM args risk-checked"]
    T3 --> DB["Bound DataSource<br/>SQL AST read-only check →<br/>DuckDB + Parquet cache"]
```

1. **Sandbox Target (`run_skill_script`)**:
   - Executes undeclared `.py` / `.sh` files under `scripts/` inside the same offline Sandbox (`Pyodide WASM` / container) as `run_code_in_sandbox`, mounting requested Parquet datasets read-only.
   - **Never silently downgrades**: If a script is declared in `scripts-on-ssh` or `scripts-on-db`, `run_skill_script` refuses with `SSH_SCRIPT` or `DB_SCRIPT` rather than running a host/DB script inside the local sandbox.
2. **SSH Host Target (`run_skill_script_on_ssh`)**:
   - Mounted **only** when at least one bound skill declares `scripts-on-ssh` **and** the agent has at least one bound SSH host.
   - **Stdin Streaming**: Script bytes are read server-side from disk, verified as valid UTF-8 (BOM stripped, no NUL bytes), and streamed over `stdin` (`bash -s` wrapped in `{\n<script>\n} < /dev/null\n` so inner commands cannot consume script lines; `python3 -` for `.py`).
   - **Security**: Reviewed script source bytes bypass raw SSH `commandAllow`/`commandDeny` regexes, while **LLM-supplied `args` are always scanned by `SecurityGateway`** (escalating to `critical` on dangerous patterns). `scriptSha256` is logged in `run_event` for Trace audit.
3. **Database SQL Target (`run_skill_sql_script`)**:
   - Mounted **only** when at least one bound skill declares `scripts-on-db` **and** the agent has at least one bound DataSource.
   - Reads the reviewed `.sql` file directly from disk (never accepts ad-hoc LLM SQL), validates single-statement `SELECT`/`WITH` + DataSource policy, and reuses the `DataSource → DuckDB + Parquet` extraction cache. Returns dataset handle + preview + `scriptSha256`.
   - For modified or ad-hoc queries, the agent reads the SQL via `get_skill_file` and calls `extract_dataset_by_sql`.

### 3.4 Unifying Local Skills & Skills over MCP
Remote skills discovered via MCP 2026-07-28 (`skills/list`, `skills/get` + SHA-256 verification + Resources fetch) implement the exact same `SkillProvider` interface as local `~/NangoSpace/skills/`:
- They appear seamlessly in `## Available Skills`, `get_skill`, `list_skill_files`, and `get_skill_file`.
- **Trust Boundary**: Remote MCP skills default to **read-only / sandbox-only**—they can **never** auto-declare `scripts-on-ssh` or `scripts-on-db` without explicit local human import and review.

### 3.5 Source-Agnostic Skill Import & Provenance (No Git Assumption)
Local skills under `~/Nango/space/skills/<id>/` do **not** assume a Git repository. Nango supports four import paths with interactive conflict resolution (`ask` → `overwrite` / `rename` / `skip`) via staged imports:
1. **Local Folder**: Browser directory upload (filtering `.git`, `node_modules`, `.DS_Store`).
2. **GitHub URL**: REST Git Trees + Raw download (no local `git` binary required).
3. **Isolated `npx skills add`**: Runs in a temporary `HOME`/`cwd` directory with minimal env allowlist and strict shell-metacharacter rejection.
4. **MCP Server (`ext/skills`)**: Installed from `McpInspector` → `Skills` tab only after `SkillsClient` SHA-256, size, and frontmatter integrity verification passes.

Provenance is persisted in an optional `.nango-source.json` sidecar (or frontmatter `source` block): `{ type: "local" | "github" | "npx" | "url" | "mcp", origin, command?, updatedAt? }`.

---

## 4. Personal Knowledge Base (LLM Wiki)

### 4.1 Three-Level Progressive Navigation
Knowledge is organized like a developer's personal wiki (compatible with VS Code, Obsidian, and Git), with **zero vector database overhead**:

1. **Level 1 — Knowledge Base & Folder Outline (Resident Prompt)**:
   For each knowledge base bound to the agent (`agents/*.md` → `kbs: [...]`), the system prompt injects only its `description` (from `INDEX.md` / `README.md`) and a compact derived folder tree with direct page counts:
   ```text
   ## Knowledge Bases
   - project-arch: Core design decisions, API contracts, and deployment runbooks
     - architecture/ (4 pages)
     - runbooks/ (3 pages)
   ```
2. **Level 2 — Folder Page List (`list_kb_pages`)**:
   Returns relative page paths, byte sizes, and optional one-line `description` (parsed from Markdown YAML frontmatter or the first prose paragraph) for a folder subtree.
3. **Level 3 — Page Read (`read_kb_page`)**:
   Reads the exact page with optional line windowing (`offset`, `limit`, 64 KB response cap) so large reference pages never blow up context.
4. **Immutable Raw Sources (`list_kb_sources`, `read_kb_source`)**:
   Read-only inspection of raw reference materials stored under `_sources/`.
5. **Lightweight Search (`search_kb`)**:
   Substring and path search across `INDEX.md` and all KB pages (capped at 3 hits per page, 20 total)—zero embedding model or vector server required.
6. **Single-KB Import (Local Folder & GitHub URL)**:
   Imports any folder containing a root `INDEX.md` via browser folder upload or GitHub REST Trees API, with interactive conflict resolution (`overwrite` / `rename` with `-N` suffix on both directory ID and frontmatter `name`) and `.nango-source.json` provenance.

### 4.2 Agent-Assisted Knowledge Accumulation (Write Path)
Unlike V1's read-only KB, V2 treats KB as a **living personal wiki** that grows alongside daily engineering work:

- **Path 1 — Interactive Co-Editing (In UI)**: When the user has a KB page open, the agent uses `propose_page_edit` to draft updates or distill a conversation into structured Markdown; the user reviews the diff and clicks Save.
- **Path 2 — Autonomous / Chat Distillation (`write_kb_page`)**:
  - Allows an agent to create or update a Markdown page under a bound `~/Nango/space/kb/<id>/` directory (e.g., *"Save today's debugging root cause and fix into `kb/project-arch/runbooks/`"*).
  - Marked `isWrite: true, riskLevel: "high"` in `ToolRegistry` → under default `auto` mode, suspends for user approval showing target path & diff summary; under `never` mode (e.g. a dedicated "Knowledge Secretary" agent), writes directly within the KB path jail.
  - **Hard Guards**: Rejects `..` traversal, ancestor-walk symlink escapes (including new-file creation), hidden dotfiles (`.nango-source.json`, `.git`), NUL bytes, `_sources/` writes, and overwriting `INDEX.md`/`README.md` via `write_kb_page`. Deleting KB pages remains a human-only UI/IDE action. Raw asset serving (`/api/workspace/kb/:id/raw`) sets `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox` to neutralize SVG XSS.

---

## 5. Security Boundaries for File-First Skills & KB

1. **Preventing Skill Poisoning**: Because `scripts-on-ssh` and `scripts-on-db` scripts bypass raw command allowlists on the assumption that they were human-reviewed, `SecurityGateway` treats any write targeting `~/NangoSpace/skills/` as **`critical`** (always requires explicit human confirmation in `auto` mode, and `skills/` is excluded from autonomous agent write scopes by default). On shared team servers, skills declaring `scripts-on-ssh` or `scripts-on-db` must enter through Git PR human review.
2. **Symlink & Path Isolation**: All `get_skill_file`, `run_skill_*`, and `read/write_kb_page` calls validate canonical real paths against their owning skill/collection root.
3. **Auditability**: Every script execution records `{ skill, script, scriptSha256, target, durationMs }` in `run_event` for Trace inspection.

---

## 6. Implementation Checklist (P2–P3)

1. **Shared Contracts** (`packages/shared/src/workspace.ts`):
   - Extend `SkillDefinitionSchema` with `scriptsOnSsh: string[]` and `scriptsOnDb: string[]`.
   - Add `KbDefinitionSchema` (`id`, `name`, `description`, `version`, `enabled`, `indexFile`, `dirPath`, `pages`, `assets`, `sources`, `folders`, `pageCount`) and `kbs: string[]` on `AgentDefinitionSchema`.
2. **Workspace Loader** (`packages/runtime/src/workspace/loader.ts`):
   - Parse `scripts-on-ssh` / `scripts-on-db` from `SKILL.md` frontmatter and validate script existence + UTF-8.
   - Scan `~/Nango/space/kb/<id>/` to derive folder outlines, `_sources/`, `assets/`, and page counts on snapshot reload.
3. **Runtime Providers** (`packages/runtime/src/skills/`, `packages/runtime/src/kb/`):
   - `SkillToolProvider`: `get_skill`, `list_skill_files`, `get_skill_file`, plus conditional script execution delegated to Sandbox / SSH / DataSource providers.
   - `KbToolProvider`: `list_kb_pages`, `read_kb_page`, `search_kb`, `list_kb_sources`, `read_kb_source`, and `write_kb_page` (approval-gated).
4. **Prompt Assembly** (`packages/runtime/src/dev-server.ts`):
   - Inject compact `## Available Skills` and `## Available Knowledge` Level-1 blocks only for skills/KBs bound to the active agent.
5. **Verification Tests** (`packages/runtime/tests/skills.test.ts`, `packages/runtime/tests/kb.test.ts`):
   - Progressive disclosure isolation (unbound skills/KBs refused with minimal error envelopes).
   - Path jail & hard guards (ancestor-walk symlink escape blocked, dotfiles & `INDEX.md` write-protected, `_sources/` read-only, SVG raw serving sandboxed).
   - Single-KB local/GitHub import with staging atomic swap and `-N` conflict rename.
