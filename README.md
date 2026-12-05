<div align="center">
  <img src="public/logo.png" alt="Nango" width="120" />

  <h1>Nango</h1>

  <p><strong>An AI-native collaboration workspace for individual or small teams.</strong></p>

  <p>
    Chat with <strong>Nango</strong>, your AI teammate. Turn one-shot answers into
    refreshable, shareable data products the whole team can build on.
  </p>

  <p>
    <img alt="Next.js"     src="https://img.shields.io/badge/Next.js-16-black?logo=next.js" />
    <img alt="React"       src="https://img.shields.io/badge/React-19-149eca?logo=react" />
    <img alt="TypeScript"  src="https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript" />
    <img alt="PostgreSQL"  src="https://img.shields.io/badge/PostgreSQL-18-336791?logo=postgresql" />
    <img alt="Drizzle ORM" src="https://img.shields.io/badge/Drizzle-ORM-C5F74F" />
    <img alt="Tailwind"    src="https://img.shields.io/badge/Tailwind-4-38bdf8?logo=tailwindcss" />
    <img alt="CopilotKit"  src="https://img.shields.io/badge/CopilotKit-AG--UI-7c3aed" />
    <img alt="License"     src="https://img.shields.io/badge/License-MIT-blue" />
  </p>

  <p>
    <a href="https://github.com/GavinZha0/nango/actions/workflows/lint-and-type-check.yml"><img alt="Lint" src="https://img.shields.io/badge/lint-passing-green" /></a>
    <a href="https://github.com/GavinZha0/nango/actions/workflows/e2e-tests.yml"><img alt="E2E" src="https://img.shields.io/badge/e2e-passing-green" /></a>
    <a href="https://github.com/GavinZha0/nango/releases"><img alt="Release version" src="https://img.shields.io/github/v/release/GavinZha0/nango?include_prereleases&sort=semver&color=green" /></a>
  </p>

  <p>
    <a href="#quick-start-docker"><strong>Quick Start</strong></a> ·
    <a href="#development-setup">Development</a> ·
    <a href="#nango-desktop-electron">Desktop</a> ·
    <a href="#architecture-overview">Architecture</a> ·
    <a href="docs/">Docs</a>
  </p>
</div>

---

## What is Nango (南瓜)?

Nango is a small-team **AI collaboration workspace**. Instead of a one-off chatbot,
it positions an AI agent — also named **Nango** — as a *colleague* who sits in
the team workspace, talks to users, picks up tasks, and works with the team to
get things done. The product's current focus is the **data analysis** workflow:
connect a database, ask a question, get a chart, save it, schedule it, share it.

Nango's design is centered around two product pillars: **AI Engine** (intelligent
collaboration) and **Artifact Engine** (artifact management), which work in tandem.

---

### AI Engine — Your AI Colleague

- **Multi-backend agent support** — Connect agno, Mastra, Dify, or build custom in-app agents on raw LLMs (OpenAI, DeepSeek, Ollama, Groq, xAI). All streams normalized to **AG-UI** protocol server-side; API keys never reach the browser.
- **Supervisor-specialist orchestration** — Nango acts as the supervisor, routing tasks to specialist agents via sync calls, tool routing, conversational handoffs, or async fire-and-forget runs.
- **Extensible tool ecosystem** — Native **MCP** servers (stdio/sse/streamable), database-resident **Skills** (reusable scripts), **SSH hosts**, and governed **Data Sources** (Postgres, MySQL, MariaDB, Vertica).
- **Custom agent builder** — Configure built-in agents with bound credentials, tools, and runtime prompts via the CopilotKit runtime.
- **Built-in voice recognition** — Client-VAD streaming with keybindings (`Ctrl+Shift+M`), supporting **SenseVoice** (offline), OpenAI, Deepgram, and FunASR.

---

### Artifact Engine — Build, Publish & Refresh

- **Artifact library** — Folder-tree catalog of AI-generated outputs (charts, code, HTML, images, PPT, reports) with full lineage trace back to the originating workflow.
- **Dashboard composition** — Combine saved artifacts into responsive grid dashboards with stable publish URLs.
- **Workflow-driven refresh** — Artifacts are backed by replayable workflows. Apply filters, refresh with live data, or use the AI editor to tweak the underlying query and save a new version.
- **Outputs that run without AI** — Many artifacts execute independently via their underlying workflow, decoupled from the chat session.

---

### Security & Governance

- **AES-256-GCM credential encryption** — All secrets encrypted at rest, decrypted server-side only, with versioned keyring and zero-downtime rotation.
- **Never exposed to agents** — Agent tools access credentials via server-side handles; raw secrets never reach the LLM or browser.
- **RBAC** — Three roles: `admin` (everything), `editor` (resource builders), `user` (consumers). Soft-delete only for user deletion.
- **Governed data access** — Read-only flags, table-level allow/deny lists, SQL parsed & validated before execution, results cached as **Parquet** for safe sharing and sandbox execution.
- **Input / output / tool guardrails** — Enforced at runtime for safe agent execution.

---

### Automation & Quality Harness


| Subsystem | Purpose | Type |
|---|---|---|
| **Verification** | Deterministic assert-on-output testing for MCP tools & workflows (json_schema, jsonpath, js_expression) | Deterministic |
| **Evaluation** | Stochastic LLM-as-Judge conversational quality assessment for agents | Stochastic |
| **Web Auto** | Playwright-based browser automation & regression testing with dual-tier eval (VM assertions + LLM visual inspection) | Deterministic + AI |

---

### Additional Capabilities

- **Schedules & async runs** — One-shot or recurring cron dispatch; async results push to a live notification inbox via SSE.
- **Sandbox code execution** — Isolated Python sandbox backed by `dify-sandbox` (default in Docker) or an ephemeral **Pyodide WebAssembly** worker under Node 24 `--permission` (default in Nango Desktop, zero Docker required).
- **Admin forensics** — Triage layouts at `/admin/run` and `/admin/run/[id]` with full run timelines.
- **Single-node multi-tenant runtime** — One process, long-lived; heavy work delegated outward. Not for serverless / multi-replica auto-scaling.

---

![Nango architecture diagram](public/image/nango-ui.png)


## Quick Start (Docker)

Requires **Docker** (≥ 20.10) and **Docker Compose** v2.

### 1. Clone

```bash
git clone https://github.com/GavinZha0/Nango.git
cd nango
```

### 2. Create `.env`

```bash
cp .env.example .env
```

Generate required secrets:

```bash
# Generate a 32-byte key for credential encryption
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
# → e.g. c60f15a2dd1bdecd92bca72728ec8104c0570832e9d8827592bfa865ba35fc5a
```

Put them into `.env`:

```dotenv
CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID=k1
CREDENTIAL_ENCRYPTION_KEYRING=k1=<the-64-hex-you-just-generated>
BETTER_AUTH_SECRET=<another-long-random-string>
NO_HTTPS=1
```

### 3. Bring everything up

```bash
docker compose up -d
```

This starts:

| Container | Purpose | Host Port (Loopback) | Docker Internal URL |
|---|---|---|---|
| `nango-app` | Nango Next.js server (auto-runs DB migrations) | `9300` | — |
| `nango-db`  | PostgreSQL 18 | `127.0.0.1:5433` → `5432` | `nango-db:5432` |
| `sandbox`   | dify-sandbox (isolated Python/Node.js code execution) | `127.0.0.1:8194` | `http://sandbox:8194` |
| `playwright`| Playwright MCP (browser automation) | `127.0.0.1:8931` | `http://playwright:8931/mcp` |
| `sensevoice`| SenseVoice ASR speech-to-text service | `127.0.0.1:10085` → `8000` | `http://sensevoice:8000` |
| `searxng`   | SearXNG self-hosted web search | `127.0.0.1:8680` → `8080` | `http://searxng:8080` |

Open **http://localhost:9300**. The first user to sign up becomes the admin automatically.

> 💡 **Bundled Services Setup**: Credentials and MCP servers are not auto-seeded — register the services you enable in **Admin → Credentials** / **MCP** (use `none` as API key for unauthenticated local services like SenseVoice and SearXNG; `dify-sandbox` for Dify Sandbox). Use the **Docker Internal URL** when `nango-app` runs in Docker, or `http://127.0.0.1:<port>` when running `pnpm dev` on the host.

---

## Development Setup

| Tool | Version |
|---|---|
| Node.js | **≥ 24** (LTS) |
| pnpm    | **≥ 12** (pinned via `packageManager`) |
| Docker  | Needed for bundled Postgres + Python sandbox |
| PostgreSQL | 18 (or `pnpm docker:db`) |

```bash
npm install -g pnpm@12   # corepack ≤ 0.36 lacks pnpm 12 native binary support
pnpm install
cp .env.example .env     # set encryption + auth secrets
pnpm docker:db           # Postgres 18 on localhost:5433
pnpm db:migrate          # apply schema
pnpm dev                 # Turbopack on http://localhost:9300
```

---

## Nango Desktop (Electron)

Nango ships as a self-contained, local-first desktop application for **Windows (NSIS x64)** and **macOS (DMG arm64/x64)** sharing 100% of the core codebase and PostgreSQL 18 schema with the Docker deployment — with **zero Docker or admin-privilege prerequisites** for end users.

### Desktop Capabilities

- **Self-contained local runtime** — Bundles Portable PostgreSQL 18, Node.js 24 LTS, and offline DuckDB 2.0 extensions; stores master keys in the OS keyring (Windows DPAPI / macOS Keychain); minimizes to the system tray so scheduled tasks and async agent runs keep running in the background.
- **Built-in Pyodide WASM Python sandbox** — Defaults to `sandbox.mode = "wasm"`: executes Python scripts (`run_code_in_sandbox`, `run_skill_script`, workflow code nodes) inside an ephemeral Node 24 `--permission` worker with in-memory MEMFS isolation, configurable Pyodide version (`sandbox.wasm.pyodide_version`, default `314.0.8`), and on-demand scientific wheels (`numpy`, `pandas`, `pyarrow`, `pytz`, `scikit-learn`, `duckdb`).
- **Native `stdio` MCP servers & curated MCP Market** — Enabled by default on Desktop (using the bundled Node runtime) with a built-in searchable MCP Market for one-click install of local CLI/browser automation servers such as `@playwright/mcp` or `uvx` tools.
- **Local workspace & guarded host tools** — Path-jailed `read_file` / `write_file` / `edit_file` / `download_file` pre-configured to `<Documents>/nango_space` with a native OS folder picker, direct local Skill folder import (remembering the origin path and comparing versions on overwrite), and approval-gated local command execution (`run_local_command`).

### Local Desktop Development

Launch the Electron shell directly against a hot-reloading Next.js dev server with `NANGO_DESKTOP=1` enabled (no standalone packaging needed):

```bash
pnpm desktop:dev
```

### Packaging the Installer

#### 1. Fetch Bundled Runtime Binaries

Download standalone portable PostgreSQL 18, Node.js 24 LTS, and offline DuckDB 2.0 extension binaries for your target platform:

```bash
# Auto-detects current OS (or use --platform=win32|darwin --arch=x64|arm64)
pnpm desktop:fetch-binaries
```

Downloads are placed under `desktop/resources/` (`pg/`, `node/`, `duckdb-extensions/`).

#### 2. Build Standalone Runtime Bundle & Archive

Compile Next.js in standalone mode, repair the `.pnpm` transitive dependency closure, and archive `.next/standalone` into `desktop/resources/standalone.tar`:

```bash
pnpm desktop:build-standalone
```

This generates `desktop/resources/standalone.tar` containing `server.js`, migrations, assets, and the verified runtime `node_modules` closure.

#### 3. Package Application Installer

Package the distribution-ready installer using `electron-builder`:

```bash
pnpm desktop:dist
```

Output artifacts:
- **Windows**: `dist/desktop/Nango Setup <version>.exe`
- **macOS**: `dist/desktop/Nango-<version>.dmg`

On first launch, Nango automatically extracts the standalone runtime to the user's data directory (`%APPDATA%/nango` on Windows or `~/Library/Application Support/nango` on macOS), initializes embedded PostgreSQL 18, runs migrations, and launches the application without requiring administrator privileges. See [`docs/desktop-architecture.md`](docs/desktop-architecture.md) for full details.

---

## Architecture Overview

![Nango architecture diagram](docs/diagrams/architecture-diagram.png)

---

## Contributing

1. Skim the relevant design notes under [`docs/`](docs/) for the subsystem you are touching.
2. Run lint, type-check, and tests: `pnpm check`.
3. For schema changes, generate a Drizzle migration and commit **both** the SQL file and the snapshot.

---

## License

[MIT](LICENSE) © Nango contributors.

<p align="right"><sub>Nango is intentionally small, opinionated, and team-shaped. We hope it makes your AI feel like a colleague rather than a vending machine.</sub></p>
