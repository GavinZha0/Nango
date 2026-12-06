# Nango Desktop Architecture & Implementation Specification

> **Related Documents**: [`docs/architecture.md`](./architecture.md) · [`docs/docker-deployment.md`](./docker-deployment.md) · [`docs/data-sources.md`](./data-sources.md) · [`docs/host-files.md`](./host-files.md) · [`docs/sandbox.md`](./sandbox.md) · [`docs/config.md`](./config.md)  
> **Status**: Implemented & Verified in Production  
> **Target Platforms**: Windows 10/11 (`x64`) · macOS 13+ (`arm64` Apple Silicon / `x64` Intel)

---

## 1. Background & Core Architectural Decisions

Nango was architected from its inception around a **single long-running Node process**—its in-process multi-tier caches, `setTimeout`-based scheduler, in-memory SSE event bus, and asynchronous run trees rely on a durable process lifecycle. This operational model makes Nango an ideal fit for packaging as a native local desktop application while maintaining a 100% shared core codebase with the multi-tenant Docker deployment.

The desktop architecture is defined by eight core decisions:

| ID | Domain | Architecture Decision | Implementation & Engineering Rationale |
| :--- | :--- | :--- | :--- |
| **D1** | **MCP Protocol & Market** | Full first-class support for **`stdio` MCP Servers** alongside `sse` and `http` (always enabled across both Desktop and Docker/Podman deployments, editor/admin RBAC gated), paired with a curated **MCP Market** (`market-catalog.json`). | Enables one-click installation and execution of local CLI/browser automation processes (e.g. `npx -y @playwright/mcp@latest`, `uvx` tools) using the bundled Node runtime in Desktop or the container's Node 24 runtime in Docker/Podman. |
| **D2** | **Data Sources & DuckDB 2.0** | Native integration with `@duckdb/node-api@2.0.0-r.1`, supporting dual modes: **In-process embedded (`:memory:`)** and optional **Quack protocol remote server (`CONNECT remote_db`)**. | No custom HTTP proxy needed. In-process mode handles zero-config local extractions to Parquet, while Quack mode supports distributed compute pushdown and cache sharing with external execution sandboxes. Bundled offline extensions prevent runtime download failures. |
| **D3** | **Local File Access** | **Native pure-JavaScript `host-files` engine** with path jail, line/byte pagination, and streaming download protection. Pre-configured to point to `<Documents>/nango_space`. | Preserves prompt budget controls, reads/writes without symlink breakout risks, and provides a native operating system folder-selection dialog (`dialog:selectFolder`) exposed safely over `contextBridge`. |
| **D4** | **Database (PostgreSQL 18)** | **Bundled portable PostgreSQL 18 binary** managed by an embedded lifecycle supervisor (`PostgresManager`), with seamless support for external PostgreSQL URLs. | 100% schema parity with Docker: retains all Drizzle ORM schemas, `uuidv7()`, `pg_advisory_lock`, and 30+ database migrations without code modifications or SQL compatibility shims. |
| **D5** | **Runtime Process Isolation** | **Bundled standalone Node.js 24 LTS binary** dedicated to executing database migrations (`docker/migrate.mjs`), the Next.js standalone server (`server.js`), and ephemeral Pyodide WASM sandbox workers (`--permission`). | Decouples server execution from Electron's internal Node runtime, eliminates V8 ABI drift / `@duckdb/node-api` mismatches, and powers the default `sandbox.mode = "wasm"` Python sandbox (`<userData>/runtime/pyodide`) with zero Docker dependency. |
| **D6** | **Zero-Loss Standalone Packaging** | Packaging `.next/standalone` as an uncompressed archive (`desktop/resources/standalone.tar`) with a **two-pass runtime self-extractor and junction materializer** (`standalone-extractor.ts`). | Completely bypasses `electron-builder`'s hardcoded root `node_modules` exclusion filter. Materializes 700+ `.pnpm` directory symlinks as Windows NTFS Junctions without requiring administrator elevation or Windows Developer Mode. |
| **D7** | **Headless Background Residency** | **Close-to-Tray background resident lifecycle** with no visible application menu bar (`win.removeMenu()`). | Keeps in-process cron schedules and asynchronous agent executions active when the main window is closed. Clean, distraction-free UI matching the web interface. |
| **D8** | **Guarded Local Shell** | Desktop-only non-interactive host command execution (`run_local_command` + background task tools `read_local_command_output` / `stop_local_command`), strictly disabled in Docker. | Lets local desktop agents run host CLI toolchains (git, build tools, scripts) behind sensitive-command guards, minimal env allowlists, output secret redaction, and tool-approval policies. |

---

## 1.1 Single-Branch Coexistence Strategy

Nango Desktop and Nango Docker share a single Git branch (`main`) and identical core application source code (`src/`):

1. **Physical Directory Boundaries**:
   - `src/`: Next.js core application, App Router pages, API handlers, AI agent runtimes, Drizzle ORM schema, and database migrations (100% shared).
   - `docker/`: Container build configuration (`Dockerfile`, `start.sh`, `migrate.mjs`).
   - `desktop/`: Desktop shell implementation (Electron main process, embedded PostgreSQL manager, standalone extractor, system tray, update controller, `electron-builder.yml`).
2. **Runtime Context Switching via Environment Variables**:
   - In container mode, `NANGO_DESKTOP` is unset, retaining standard Docker defaults.
   - In desktop mode, `desktop/server-manager.ts` injects `NANGO_DESKTOP=1` alongside `NANGO_USER_DATA_DIR`, `NANGO_DEFAULT_HOST_FILE_ROOT`, and `NANGO_DUCKDB_EXTENSION_DIR` (subdirectories such as `cache/datasource` and `runtime/pyodide` are derived in code from `NANGO_USER_DATA_DIR`).
3. **Continuous Integration**:
   - Every merge to `main` builds both the multi-architecture Docker image and the Windows `.exe` / macOS `.dmg` release packages.

---

## 2. System Architecture Diagram

```mermaid
flowchart TD
    subgraph DesktopApp["Nango Desktop Package (Windows NSIS .exe / macOS .dmg)"]
        Main["Electron Main Process<br/>(Single Instance Lock / Tray / Port Allocation / Crash Supervisor / Auto-Updater)"]
        Keyring["OS Secure Keyring<br/>(Windows DPAPI / macOS Keychain)<br/>Stores CREDENTIAL_ENCRYPTION_KEYRING (k1=...)"]
        UI["Electron BrowserWindow<br/>(Loads http://127.0.0.1:<appPort>)<br/>Menu Bar Removed (win.removeMenu)"]

        subgraph BundledResources["Packaged extraResources (Signed)"]
            Archive["standalone.tar<br/>(Contains full Next.js standalone + .pnpm closure)"]
            PG18["Portable PostgreSQL 18 Binaries<br/>(initdb, postgres, pg_ctl, pg_isready)"]
            Node24["Bundled Node.js 24 LTS Executable"]
            DuckExt["Bundled DuckDB Extensions<br/>(postgres, mysql, quack)"]
        end

        subgraph UserDataDir["Persistent User Data Directory (%APPDATA%/nango or ~/Library/Application Support/nango)"]
            ExtractedRuntime["runtime/standalone/<br/>(Extracted bundle with materialized NTFS Junctions)"]
            WasmCache["runtime/pyodide/<version>/<br/>(On-demand Pyodide core & scientific wheels)"]
            PGData["pgdata/<br/>(Embedded PostgreSQL 18 cluster)"]
            SecretsBin["secrets.bin<br/>(safeStorage encrypted passwords & keyring)"]
            LogsDir["logs/server.log<br/>(Consolidated stdout/stderr streams)"]
        end

        subgraph StandaloneServer["Next.js Standalone Process (Node 24 LTS)"]
            HostFiles["host-files Engine<br/>(Path Jail + Streaming Pagination)"]
            WasmSandbox["WasmSandboxAdapter<br/>(Ephemeral Node 24 --permission Pyodide Worker)"]
            McpPool["McpProviderPool<br/>(SSE / HTTP / Stdio)"]
            DuckInProc["In-Process @duckdb/node-api<br/>(Writes to cache/datasource)"]
        end
    end

    subgraph LocalHost["Local Host Resources"]
        WorkspaceDir["Workspace Directory<br/>(Default: Documents/nango_space)"]
        StdioProcs["Local Stdio MCP Process Tree<br/>(e.g., npx @playwright/mcp controlling native Chrome)"]
    end

    subgraph ExternalServices["External / Network Services (Optional)"]
        DuckServer["Remote DuckDB 2.0 Server (duckdb -serve)<br/>Quack Protocol Federated Queries"]
        Sandbox["dify-sandbox (127.0.0.1:8194)"]
        OptionalAI["SenseVoice / Ollama / SearXNG"]
    end

    Main -->|1. requestSingleInstanceLock & Load Secrets| Keyring
    Main -->|2. Extract & Materialize Junctions if needed| Archive
    Archive --> ExtractedRuntime
    Main -->|3. Allocate Ports & Boot| PG18
    PG18 --> PGData
    Main -->|4. Spawn migrate.mjs -> server.js| Node24
    Node24 --> ExtractedRuntime
    ExtractedRuntime --> StandaloneServer
    Main <-->|5. Render Window & folder-picker IPC| UI
    StandaloneServer -->|TCP 127.0.0.1:<pgPort>| PG18
    StandaloneServer --> HostFiles & McpPool & DuckInProc
    HostFiles <-->|Direct Jail-Controlled I/O| WorkspaceDir
    McpPool <-->|stdin/stdout + Process Tree Cleanup| StdioProcs
    DuckInProc <-->|"Quack Protocol (ATTACH 'quack:...')"| DuckServer
    StandaloneServer <-->|HTTP| Sandbox & OptionalAI
```

---

## 3. Standalone Packaging & Self-Extraction Engine

### 3.1 The `electron-builder` `node_modules` Exclusion Problem

`electron-builder` contains hardcoded directory filtering logic inside `app-builder-lib/out/util/filter.js`:
```javascript
if (relative === "node_modules") {
  return false;
}
```
When packaging `extraResources`, any source directory whose root entry is named `node_modules` is silently dropped without warnings. In Next.js standalone output, runtime dependencies reside under `.next/standalone/node_modules/` in an isolated `.pnpm` structure containing hundreds of directory symlinks. Consequently, direct packaging yields an incomplete bundle that fails on launch with `ERR_MODULE_NOT_FOUND` (e.g. for external packages like `pg` or `pino`).

### 3.2 The `standalone.tar` Archive Pipeline

To ensure 100% fidelity without data loss:
1. **Build & Repair** (`scripts/build-standalone.mjs` & `scripts/repair-standalone.mjs`):
   - Builds Next.js in standalone mode (`NEXT_STANDALONE_OUTPUT=true pnpm build`).
   - Copies required runtime external closures into `.next/standalone/node_modules/.pnpm`.
   - Preserves Turbopack's hashed external module proxies in `.next/node_modules/` (such as `pino-*`).
   - Packages `.next/standalone` into a single, uncompressed tar archive: `desktop/resources/standalone.tar` (~420 MB), preserving all symbolic links and directory structures.
2. **Packaging Config** (`desktop/electron-builder.yml`):
   - Ships `desktop/resources/standalone.tar` as an atomic `extraResource`. Because the file is named `standalone.tar`, it completely bypasses `electron-builder`'s directory filter.

### 3.3 Two-Pass Self-Extraction & Zero-Elevation Junction Materialization

Implemented in [`desktop/standalone-extractor.ts`](file:///d:/AI/nango/desktop/standalone-extractor.ts):

1. **Version-Gated Fast Path**:
   - The extractor checks `<userData>/runtime/standalone/.version`. If the recorded version matches the running `app.getVersion()`, extraction is bypassed completely, achieving a **0 ms startup overhead** on subsequent launches.
2. **Two-Pass Streaming Extraction**:
   - **Pass 1 (Streaming Files & Folders)**: Using `tar.Parser`, regular files and directories are streamed to disk. Any entry with `type === "SymbolicLink"` is deferred into an in-memory queue without attempting resolution.
   - **Pass 2 (Deferred Junction/Symlink Materialization)**: Once all physical target directories exist on disk, the deferred link queue is processed:
     - On **Windows (`win32`)**: Relative symlink targets are resolved against the symlink's parent directory and materialized using native directory junctions:
       ```typescript
       fs.symlinkSync(targetAbsPath, destPath, "junction");
       ```
       > **Critical Guarantee**: Windows directory junctions require **zero administrative privileges** and function out-of-the-box regardless of whether Windows Developer Mode is enabled.
     - On **POSIX (macOS / Linux)**: Standard relative symlinks (`fs.symlinkSync(linkpath, destPath)`) are created.
3. **Atomic Completion**:
   - Writes the `.version` marker file to signify complete, valid extraction.

---

## 4. Subsystem Implementations

### 4.1 Process Lifecycle, Single-Instance Lock & Keyring

1. **Single-Instance Enforcement** ([`desktop/main.ts`](file:///d:/AI/nango/desktop/main.ts)):
   - Immediately requests `app.requestSingleInstanceLock()`. If false, the secondary process exits immediately and signals the primary process via `second-instance` to focus the existing window. This prevents concurrent write collisions on the embedded PostgreSQL cluster.
2. **OS-Backed Keyring Management** ([`desktop/keyring.ts`](file:///d:/AI/nango/desktop/keyring.ts)):
   - Generates and encrypts a 256-bit AES master key (`k1=<64-hex-characters>`) and a secure PostgreSQL master password using Electron's `safeStorage` API (Windows DPAPI / macOS Keychain).
   - Persisted securely to `<userData>/secrets.bin`.
   - Injected into the standalone server process via `CREDENTIAL_ENCRYPTION_KEYRING` and `CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID=k1`.
   - Includes automatic backward-compatibility migration for legacy `v1:` key format.

### 4.2 Dynamic Port Allocation & URL Binding

Implemented in [`desktop/port-finder.ts`](file:///d:/AI/nango/desktop/port-finder.ts):
- Scans for an open port starting at `15432` for PostgreSQL.
- Scans for an open port starting at `9300` for the Next.js standalone application.
- Injects the allocated ports and synchronously updates `BETTER_AUTH_URL=http://127.0.0.1:<appPort>` and `PORT=<appPort>` into `ServerManager`, ensuring Better Auth cookie domain and origin verification succeed even when the default port is occupied.

### 4.3 Portable PostgreSQL 18 & Database Migrations

Implemented in [`desktop/postgres-manager.ts`](file:///d:/AI/nango/desktop/postgres-manager.ts):
1. **Cluster Initialization & Version Guard**:
   - Validates `<userData>/pgdata/PG_VERSION`. If the cluster does not exist, runs `initdb` with UTF-8 encoding.
2. **Stale Lock Cleanup**:
   - Detects abnormal shutdown lock files (`postmaster.pid`). Reads the first line to obtain the recorded PID; if no active process matches the PID, removes the stale lock file before starting.
3. **Execution & Supervision**:
   - Spawns `postgres` directly with local loopback binding (`127.0.0.1`), logging to `<userData>/logs/postgres.log`.
   - Verifies readiness via lightweight loopback TCP socket probing on `127.0.0.1:<pgPort>` (avoiding repeated `pg_isready` subprocess spawns; `createdb` / `migrate.mjs` handle any transient startup-phase retries).
4. **Migration Runner & Server Readiness** ([`desktop/server-manager.ts`](file:///d:/AI/nango/desktop/server-manager.ts)):
   - Spawns the bundled Node 24 executable against `docker/migrate.mjs` before launching `server.js`, skipping the subprocess when `<userData>/runtime/.migrated-version` already matches `appVersion` on an existing cluster (assumes the bundled standalone build and local `<userData>/pgdata` cluster evolve together by `appVersion`).
   - Applies pending Drizzle ORM migrations against the local cluster automatically.
   - Polls `GET /api/health` (unauthenticated, DB-free liveness probe) on the local standalone server port until ready.

### 4.4 Next.js 16 App Router & Turbopack Stability

1. **Worker Threads Runtime Strategy** ([`next.config.ts`](file:///d:/AI/nango/next.config.ts)):
   - Configures `turbopackPluginRuntimeStrategy: "workerThreads"` under `experimental`.
   - Resolves a known Windows issue where Turbopack's default `childProcesses` strategy for PostCSS evaluation (e.g. KaTeX styles) causes helper Node processes to disconnect abruptly.
2. **Preservation of External Module Proxies**:
   - `scripts/repair-standalone.mjs` retains Turbopack's `.next/node_modules/` proxy bundles (e.g., `pino-*`), preventing runtime `Cannot find module` errors during instrumentation hooks.

### 4.5 `stdio` MCP Server Architecture & MCP Market

1. **Always-Enabled Runtime Support**:
   - `stdio` MCP servers are unconditionally enabled in both Desktop and Docker/Podman deployments (no environment-variable toggle); creation and management are governed by `editor` / `admin` RBAC on `/api/mcp-servers`.
2. **Process Tree Supervision & Cleanup** (`src/lib/mcp/stdio-spawn.server.ts`):
   - Prepends the bundled Node/npx directory (`path.dirname(process.execPath)` in desktop mode) to `PATH`, allowing `stdio` MCP commands (e.g., `npx -y @playwright/mcp@latest`) to execute on machines without a global Node.js installation.
   - On Windows, wraps process termination with recursive task termination (`taskkill /PID <pid> /T /F`) to prevent orphaned `cmd.exe`, `node.exe`, or browser instances.
   - Hooks into server shutdown (`SIGTERM`, `SIGINT`, `beforeExit`) to guarantee clean termination of all child processes.
3. **Curated MCP Market** (`src/lib/mcp/market-catalog.json`, `src/lib/mcp/market-catalog.ts`, `McpPanel.tsx`):
   - Curated **MCP Market** (`src/lib/mcp/market-catalog.json`, `src/lib/mcp/market-catalog.ts`, `McpPanel.tsx`):
     - Ships a searchable, category-filtered catalog of pre-configured `stdio`, `http`, and `sse` MCP servers (`MCP_MARKET_CATALOG`) directly inside the MCP sidebar panel.
     - Each entry defines default transport (`command` / `args` / `env` / `url`), optional `credentialEnvName`, and a `setupHint` seeded into `mcp_server.note` on install so users can install, bind credentials, and run discovery in a few clicks.
     - In Desktop mode, `GET /api/mcp-servers/runtime-env` (`src/lib/mcp/runtime-env.server.ts`) probes host toolchains (`Node`, `uvx`, `Python`, `Git`, `Chrome/Edge`) and renders a compact status bar in the Market tab with one-click install command copy for missing runtimes. `ServerManager` also merges the user's POSIX login-shell `PATH` and common host bin directories so `uvx` / Homebrew / Git binaries resolve cleanly from GUI launches.

### 4.6 Native Host File Integration & Workspace Folder

1. **Documents Redirection Support**:
   - Resolves `<app.getPath("documents")>/nango_space` dynamically, accommodating Windows OneDrive folder redirection.
   - Creates the directory on startup and seeds `host.file.root` into `system_config` if not already set.
2. **Native Folder Picker & Session File Path Bridge**:
   - Securely exposed via `preload.ts` (`contextBridge.exposeInMainWorld("nangoDesktop", { selectFolder, getAppVersion, getPathForFile })`).
   - `selectFolder` invokes Electron's `dialog.showOpenDialog({ properties: ["openDirectory"] })` (consumed by Admin settings, Skills import, and KB import).
   - `getPathForFile` wraps Electron's `webUtils.getPathForFile(file)` so large text files (>64 KiB) and Office/PDF files attached or dropped into chat link zero-copy via `POST /api/chat/session-files/link` (while Web/Docker deployments upload to per-user isolated temp storage via `POST /api/chat/session-files/upload`), granting temporary single-file read-only access scoped to the authenticated user.

### 4.7 System Tray & Window Presentation

Implemented in [`desktop/tray.ts`](file:///d:/AI/nango/desktop/tray.ts) and [`desktop/main.ts`](file:///d:/AI/nango/desktop/main.ts):
1. **Splash Window**:
   - Displays a lightweight frameless `data:text/html` splash window immediately after `app.whenReady()` with live startup phase updates, closing automatically once the main window finishes loading (or on fatal startup error).
2. **Clean UI**:
   - Invokes `win.removeMenu()` to completely remove default application menus (`File`, `Edit`, `View`, `Window`), preserving a pure web-like aesthetic.
3. **Close-to-Tray Residence**:
   - Closing the window (`X` button) intercepts the `close` event when not quitting, hiding the window to the tray while keeping background agent runs and scheduled tasks active.
4. **Tray Menu**:
   - English system tray menu:
     - `Open Nango`: Restores and focuses the main window.
     - `Open Workspace Folder`: Opens the workspace directory in File Explorer / Finder.
     - `Open Logs Folder`: Opens the application logs directory.
     - Dynamic Update item (`Check for Updates…` → `Update to vX.Y.Z` → `Downloading (vX.Y.Z) N%…` → `Restart to Install vX.Y.Z`): runs metadata-only checks (`autoDownload = false`); clicking downloads & installs after graceful shutdown on Windows, or opens the matching GitHub Release page on macOS.
     - `Quit Nango`: Triggers orderly shutdown.
5. **Orderly Shutdown Sequence**:
   - Notifies Next.js server to run `instrumentation.ts` cleanup (via `SIGTERM` on POSIX or the piped `stdin` `__NANGO_SHUTDOWN__\n` sentinel on Windows), closing pooled `stdio` MCP child trees and scheduler timers before a 5s `SIGKILL` fallback.
   - Stops the PostgreSQL cluster via `pg_ctl stop -D <pgdata> -m fast`.
   - Exits the Electron main process.

### 4.8 Desktop Local Shell (`run_local_command`)

Implemented under `src/lib/local-shell/` (`executor.server.ts`, `command-guard.server.ts`, `env.server.ts`, `redact.server.ts`, `shell-detect.server.ts`, `task-store.server.ts`, `runtime-tools.ts`, `schema.ts`):

1. **Desktop-Only Gate**:
   - `isLocalShellEnabled()` requires **both** `process.env.NANGO_DESKTOP === "1"` and `host.shell.enabled = true`. Docker deployments always fail closed with `LOCAL_SHELL_DISABLED` regardless of DB config.
2. **Tool Surface**:
   - `run_local_command` is a per-agent toggle in `BUILTIN_TOOLS`. When bound, `read_local_command_output` and `stop_local_command` are auto-mounted alongside it to inspect and terminate long-running `background: true` tasks.
   - Non-interactive only (`stdin: "ignore"`). Shell selection (`host.shell.default_shell = "auto"`) picks PowerShell on Windows and `SHELL`/zsh/bash on POSIX, with per-call override (`powershell`, `cmd`, `bash`, `zsh`, `sh`).
3. **Working Directory & Guardrails**:
   - Defaults `cwd` to `host.file.root`. Relative paths stay inside `host.file.root`; absolute paths elsewhere require `host.shell.allow_any_cwd = true` (Desktop default), while Nango's own application root and `<userData>` secrets directory remain permanently blocked.
   - Pre-execution `checkSensitiveCommand` blocks commands targeting `.env` files, host credential stores, or sensitive environment variables (`SENSITIVE_ACCESS_DENIED`).
   - Runs with `extendEnv: false` via `buildSafeLocalEnv` (minimal system allowlist + non-secret `host.shell.env_passthrough`), ANSI stripping, secret redaction (`redactShellOutput`), mid-truncation (30,000 chars), cross-platform process-tree cleanup (`killProcessTree`), and high-risk approval / headless deny classification in `src/lib/agent-pipeline/risk-registry.ts`.

---

## 5. Security Architecture

1. **Path Jail & Symlink Defense**:
   - Built-in `host-files` tools enforce strict ancestor containment, neutralizing drive letters, relative traversals, and symlink escape attempts.
2. **Zero Plaintext Secrets**:
   - Master encryption key is stored encrypted via OS DPAPI / Keychain. Plaintext keys are never written to disk or logged.
3. **Environment Isolation for MCP Subprocesses**:
   - Subprocesses spawned via `stdio` MCP receive sanitized system environment variables via `getDefaultEnvironment()`, preventing host process secrets (`BETTER_AUTH_SECRET`, `CREDENTIAL_ENCRYPTION_KEYRING`) from leaking to third-party tools.
4. **Local Network Confinement**:
   - Embedded PostgreSQL and standalone Next.js server bind exclusively to loopback interfaces (`127.0.0.1`), preventing exposure on local area networks.
5. **Isolated Pyodide WASM Sandbox (`sandbox.mode = "wasm"`)**:
   - Desktop defaults to `WasmSandboxAdapter` (see [`docs/sandbox.md`](./sandbox.md) §3.2): each Python run executes in a fresh Node 24 worker launched with `--permission` (read-only access limited to `<userData>/runtime/pyodide/<version>` and the worker script; zero host writes, no `child_process`, no host env). Core files and scientific wheels are downloaded on demand by the host process rather than bundled into the installer.
6. **Local Shell Containment & Secret Redaction**:
   - `run_local_command` is strictly Desktop-only, runs with `extendEnv: false`, blocks access to `.env` / Nango's `<userData>` secrets directory, redacts secrets from stdout/stderr, and requires user approval under default guardrails.

---

## 6. Build, Verification & Packaging Workflow

### 6.1 Prerequisites

- Node.js >= 24
- pnpm >= 12
- Operating System: Windows 10/11 x64 or macOS 13+

### 6.2 Development & Packaging Commands

```bash
# Fast local development (compiles desktop/*.ts, starts next dev with NANGO_DESKTOP=1, opens Electron window)
pnpm desktop:dev
# Or attach Electron to an already-running dev server:
pnpm desktop:dev -- --attach

# 1. Fetch precompiled external binaries (PostgreSQL 18 & Node.js 24 LTS)
pnpm desktop:fetch-binaries

# 2. Build Next.js standalone bundle and archive to desktop/resources/standalone.tar
pnpm desktop:build-standalone

# 3. Compile Electron TypeScript sources and stage runtime dependency closure
pnpm desktop:compile

# 4. Generate production installer (Windows NSIS installer or macOS DMG)
pnpm desktop:dist
```

### 6.3 Verification Test Suites

```bash
# Run all desktop unit and packaging test suites
pnpm vitest run tests/unit/desktop/

# Verify comment integrity guidelines
pnpm comments:check

# Run TypeScript static type verification
pnpm check-types
```

---

## 7. Directory Layout Reference

```text
nango/
├── desktop/
│   ├── electron-builder.yml         # electron-builder packaging config (NSIS & DMG)
│   ├── electron-types.ts            # Decoupled TypeScript interfaces for Electron APIs
│   ├── keyring.ts                   # DPAPI/Keychain credential keyring & secrets management
│   ├── main.ts                      # Electron lifecycle coordinator & single-instance lock
│   ├── port-finder.ts               # Free port scanner for PostgreSQL and Next.js
│   ├── postgres-manager.ts          # Portable PostgreSQL initdb, lifecycle & lock recovery
│   ├── preload.ts                   # Secure contextBridge IPC exposure (dialog:selectFolder)
│   ├── server-manager.ts            # Node.js standalone supervisor & output stream pipeline
│   ├── standalone-extractor.ts      # Two-pass tar extractor & zero-elevation junction materializer
│   ├── tray.ts                      # System tray creation, menu handling & close-to-tray logic
│   ├── updater.ts                   # Safe update supervisor via electron-updater
│   ├── assets/                      # Tracked desktop icons (macOS 18x18 & @2x 36x36 trayTemplate)
│   ├── resources/
│   │   ├── standalone.tar           # Archived Next.js standalone runtime bundle
│   │   ├── pg/                      # Precompiled portable PostgreSQL 18 binaries
│   │   ├── node/                    # Precompiled official Node.js 24 LTS binaries
│   │   ├── duckdb-extensions/       # Prepackaged offline DuckDB extensions
│   │   └── icons/                   # Multi-resolution app and tray icons
│   └── scripts/
│       ├── fetch-binaries.mjs       # Cross-platform binary downloader with SHA-256 checks
│       ├── stage-updater-runtime.mjs # Runtime dependency staging for electron-updater & tar
│       └── after-sign.mjs           # Inside-Out Mach-O code signing & notarization pipeline
├── scripts/
│   ├── build-standalone.mjs         # Standalone build orchestrator & tar packaging
│   └── repair-standalone.mjs        # Standalone dependency closure repair script
└── tests/unit/desktop/
    ├── desktop-packaging.test.ts    # Tests for staging, archivers, and packaging scripts
    └── desktop-runtime.test.ts      # Tests for keyring, port-finder, postgres & server managers
```
