# Sandbox Integration Layer

> Audience: backend engineers building code-execution capabilities, contributors adding new isolation backends
> See also: `docs/architecture.md` §3.3, `docs/data-sources.md`

The sandbox integration layer is one of the three peer integration layers in Nango (`docs/architecture.md` §3.3). It hides OS-level isolation diversity behind a single typed contract and exposes a uniform `run` operation to the agent runtime. Its consumers are agents that need to execute generated Python (and later Node.js / shell) for data analysis. Its inputs are the agent's command + Parquet datasets prepared by the data-source layer.

**Status:** Shipped — code lives under `src/lib/sandbox/` (`types.ts`, `errors.ts`, `path-mapper.ts`, `output.ts`, `registry.server.ts`, `runtime-tools.ts`, `index.ts` plus `adapters/service/` and `adapters/wasm/`). Two backends are available, selected explicitly by `sandbox.mode`:
- **`service`** (Docker default): external HTTP execution via `dify-sandbox`.
- **`wasm`** (Nango Desktop default): isolated Pyodide WebAssembly worker (version configured via `sandbox.wasm.pyodide_version`, default `314.0.8`, Python only), spawned per run in an ephemeral Node 24 child process guarded by `--permission`.

---

## 1. Goals and non-goals

### Goals

- One uniform interface (`ISandboxAdapter`) so the agent tool surface is identical regardless of the underlying isolation tech.
- Explicit backend selection via `sandbox.mode` (`"service"` | `"wasm"`, no `auto` fallback): Docker defaults to `"service"`, Nango Desktop defaults to `"wasm"`.
- A **cwd-relative path contract** (`./tmp/data/<name>/`) so agent-generated code never sees host filesystem paths. The service adapter surfaces declared datasets via volume mount (`.cache/datasource/parquet:/var/sandbox/sandbox-python/tmp/data:ro`); the WASM adapter reads declared Parquet files in the host process and transfers them into Pyodide's in-memory MEMFS via IPC.
- Hard limits: timeout (full wall-clock including init/package load/exec), memory (cgroup in `service`; parent-polled soft RSS kill via `sandbox.wasm.max_rss_mb` in `wasm`).
- Output truncation + path masking so a noisy or hostile script cannot flood the agent context or leak host paths.
- On-demand verified Pyodide package downloads (`sandbox.wasm.auto_download` + `sandbox.wasm.packages`, default `numpy,pandas,pyarrow,pytz,polars,matplotlib,scikit-learn,duckdb,scipy,xgboost,statsmodels,pillow,networkx`) performed by the host process with SHA-256 verification against `pyodide-lock.json`, keeping the runtime out of the Docker image and Desktop installer.

### Non-goals (V1)

- Persistent / session-level sandboxes. Every `run()` is ephemeral: process exits → namespace destroyed → tmp cleared. The shared cache is the only persistence mechanism.
- Inter-sandbox communication. Sandboxes never see each other; if two analyses need to share an intermediate, the orchestration is in the agent's sequence of `run` calls, not inside the sandbox.
- Sandboxed script execution as a user-facing primitive ("upload code and run it"). V1's threat model is *agent-generated code* (LLM-controlled, mostly trusted but might have bugs). User-uploaded untrusted code raises the security bar significantly and would force Nsjail / Docker as the only allowed backends.
- GPU / large-memory workloads. The 256 MB / 0.8-CPU envelope targets data analysis at the scale of `pandas.DataFrame`s up to ~10⁶ rows.

---

## 2. The contract

**`SandboxBackend`**: `"service" | "wasm"`

**`SandboxInput`**
| Field | Type | Description |
|---|---|---|
| `command` | `string[]` | argv array — never a shell string. |
| `stdin` | `string?` | Optional content piped to stdin. |
| `datasets` | `string[]?` | Dataset names to expose read-only at `./tmp/data/<name>/` in cwd. |
| `inputFiles` | `Record<string, Buffer>?` | Extra files written to cwd before execution. |
| `timeoutMs` | `number?` | Hard timeout (default: 30000). |
| `maxMemoryMb` | `number?` | Memory cap (default: 256). |
| `maxCpuCores` | `number?` | CPU cap (default: 0.8). |

**`SandboxOutput`**
| Field | Type | Description |
|---|---|---|
| `stdout`, `stderr` | `string` | Truncated, path-masked output. |
| `exit_code` | `number` | Process exit code (124 on timeout). |
| `duration_ms` | `number` | Wall-clock time. |
| `termination` | `enum?` | `"timeout" \| "oom" \| "signal" \| "abort"` |

**`ISandboxAdapter`**
- `backend`: Backend type.
- `displayName`: Human-readable name.
- `isAvailable()`: Returns true if usable in the current environment.
- `run(input: SandboxInput)`: Executes command in a fresh sandbox and returns `SandboxOutput`.

Three things the contract makes explicit:


1. **`command` is `string[]`, never a shell string.** Eliminates an entire class of injection bugs the moment an agent constructs the command from user input.
2. **`datasets` are names, not paths.** The runner resolves them via the data-source layer. The sandbox layer stays in its lane.
3. **No `acquire`/`release`.** Every `run` is a fresh sandbox. Session-level reuse is a deliberate non-goal in V1.

---

## 3. Backends

```
src/lib/sandbox/
  types.ts                          # ISandboxAdapter, SandboxInput, SandboxOutput
  registry.server.ts                # ADAPTERS ("service" | "wasm") + dynamic mode routing
  path-mapper.ts                    # virtual ↔ host path resolution + output masking
  output.ts                         # truncate, mask, structured error mapping
  static-scan.ts / code-ast-scan.ts # pre-execution guardrail & tree-sitter AST scan
  errors.ts                         # SandboxError, BackendUnavailableError, ...
  adapters/
    service/
      adapter.server.ts             # REST API bridge to dify-sandbox (/v1/sandbox/run)
    wasm/
      runtime-manifest.ts           # CDN URL builder, version validation, import extraction
      runtime-manager.server.ts     # on-demand Pyodide core + wheel cache manager
      wasm-worker.mjs               # isolated Node 24 --permission Pyodide worker
      adapter.server.ts             # WasmSandboxAdapter (Python-only, IPC + RSS watchdog)
src/app/api/admin/sandbox/wasm/
  route.ts                          # Admin GET status / POST explicit runtime install
docker/dify-sandbox/
  Dockerfile                        # dify-sandbox service Dockerfile
  requirements.txt                  # aggregated skill python dependencies
  config.yaml                       # dify-sandbox configuration
```

### 3.1 ServiceSandboxAdapter (dify-sandbox)

Service mode connects to an external REST-based code execution sandbox (`dify-sandbox`).

- **Endpoint**: `POST /v1/sandbox/run` with `X-Api-Key` authentication header.
- **Credentials**: Automatically looked up from `CredentialTable` (provider: `dify-sandbox`, serviceType: `integration`).
- **Python deps are hand-maintained**: `docker/dify-sandbox/requirements.txt` lists every package baked into the sandbox image. There is no network at runtime, so adding a package means editing the file, rebuilding/recreating the container, and committing the change. A skill's frontmatter `dependencies-python` declaration is advisory only and is not parsed by the application.

### 3.2 WasmSandboxAdapter (Pyodide — Desktop default)

WASM mode runs Python scripts in an ephemeral **Pyodide WebAssembly** runtime inside an isolated **Node.js 24** child process, requiring no Docker or local Python installation.

- **Version & on-demand downloads**:
  - Controlled by `sandbox.wasm.pyodide_version` (default `"314.0.8"`, Python `3.14.2`, with official wheels for `numpy`, `pandas`, `pyarrow`, `pytz`, `scikit-learn`, `duckdb`, and `matplotlib`). Changing the config value downloads into a separate `<runtimeDir>/<version>/` folder without touching code or prior caches.
  - Cache location: `NANGO_WASM_RUNTIME_DIR` (Desktop defaults to `<userData>/runtime/pyodide`), falling back to `<repoRoot>/.cache/pyodide`.
  - When `sandbox.wasm.auto_download` is `true` (Desktop default; `false` in Docker), the trusted host process downloads the ~13.5 MB core files over HTTPS on first use and on-demand downloads only the allowlisted scientific wheels (`sandbox.wasm.packages`; use `*` to allow all, or leave empty to disallow all) imported by the script, verifying each wheel against the release's `pyodide-lock.json` SHA-256. Admins can also inspect or pre-install via `GET/POST /api/admin/sandbox/wasm`.
- **Isolation boundary**:
  - Each `run()` spawns a fresh `wasm-worker.mjs` with `node --permission --allow-fs-read=<runtimeDir> --allow-fs-read=<workerDir>` and a minimal `env` (`NODE_ENV=production` only): zero host write access, no reads outside the Pyodide runtime dir, no `child_process`, no `worker_threads`, no native addons, and no `process.binding` (a minimal init-only shim supplies `fs.constants` to Emscripten's `NODEFS.staticInit()` and immediately restores `process.binding` before user code runs).
  - Declared Parquet `datasets` are read on the host (capped at 128 MB) and transferred over Node IPC into Pyodide's in-memory **MEMFS** (`/work/tmp/data/<name>/`); the worker never gets read access to `.cache/datasource/`.
  - Python's `js`, `pyodide_js`, and `_pyodide_core` bridge modules are blocked in both `static-scan.ts` (`BANNED_JS_BRIDGE`) and the worker preamble (`sys.modules[...] = None`), and JS network globals (`fetch`, `http`/`net`/`dns`) are neutered before user code executes. Note: Node 24's `--permission` model does not include a kernel-level `--deny-net` flag, so strict zero-egress workloads should use `service` mode.
- **Limits & language scope**:
  - **Python only** — `javascript` and `bash` (`.sh`) fail closed with an explicit error directing operators to `sandbox.mode = "service"`.
  - Full wall-clock `timeoutMs` covers worker boot, Pyodide init, package loading, and execution (`killProcessTree` → `termination: "timeout"`, `exitCode: 124`).
  - `sandbox.wasm.max_rss_mb` (default `1024`) enforces a cross-platform soft RSS ceiling polled every 250 ms (`termination: "oom"`, `exitCode: 137`); it is a parent-monitored soft cap rather than a Linux cgroup hard limit.

### 3.3 Backend selection

`registry.server.ts` routes dynamically on every `getActiveAdapter()` call based on `sandbox.mode` (`"service"` default in Docker, `"wasm"` default when `NANGO_DESKTOP=1`; there is no `auto` fallback). Changing `sandbox.mode` in Admin → Config takes effect immediately without a restart. Both modes fail closed with `BackendUnavailableError` when their selected backend is unavailable.

Boot emits one log line so the status is grep-able:
```
[nango] sandbox active backend: service   # or: wasm
```

---

## 4. In-sandbox path contract

The agent never sees host paths. Everything is **cwd-relative**:

| In-sandbox path | Realised by | Access |
|---|---|---|
| `./tmp/data/<name>/` | `service`: bind mount `<cacheRoot>/<name>/` → `/tmp/data/<name>`<br/>`wasm`: host-read `.parquet` buffers copied via IPC into MEMFS `/work/tmp/data/<name>/` | read-only (container mount / ephemeral in-memory copy) |
| `./` (cwd itself) | `service`: container working directory<br/>`wasm`: Pyodide MEMFS `/work` | read-write, cleared on exit |
| `/tmp/` | `service`: container tmpfs<br/>`wasm`: Pyodide MEMFS `/tmp` | read-write, cleared on exit |

`path-mapper.ts` exposes:

- `SANDBOX_DATA_DIR = "tmp/data"` — the cwd-relative subdir
- `resolveDatasetHostDir(name) → host path` — adapter mount-source
- `maskOutput(text, mapping) → text` — rewrites any host / container absolute paths leaked into stdout / stderr back to cwd-relative form

Reasoning for masking: even a well-behaved Python script that prints a `FileNotFoundError` exposes the absolute path it tried. We unify the LLM's view to `./tmp/data/<name>/...` at the output boundary so error feedback round-trips into the next call without translation.

---

## 5. Output handling

Two pieces, both implemented in `output.ts`:

### 5.1 Truncation

| Stream | Cap |
|---|---|
| `stdout` | 20 000 chars |
| `stderr` | 10 000 chars |

Mid-truncation: keep first half + `... [truncated N chars] ...` + last half. Stderr is end-truncated (the most useful info is the trailing exception).

### 5.2 Path masking

Pure string replace, applied longest-prefix-first to avoid nested-substitution corruption. Forms get rewritten per declared dataset (covers ways an absolute path can leak from the service backend):

| Found in stderr / stdout | Rewritten to |
|---|---|
| `<cacheRoot>/<name>/...` | `./tmp/data/<name>/...` |
| `/tmp/data/<name>/...` (container absolute) | `./tmp/data/<name>/...` |
| `<cacheRoot>/...` (fallback, undeclared dataset) | `./tmp/data/...` |
| `/opt/python/lib/python3.14/site-packages/...` (container cwd) | `./...` |

### 5.3 Termination → structured error

`SandboxOutput.termination` lets the agent tool layer translate to a structured error envelope the LLM can act on:

```json
{ "ok": false, "error": { "code": "TIMEOUT", "message": "..." } }
{ "ok": false, "error": { "code": "OOM", "message": "..." } }
{ "ok": false, "error": { "code": "SECURITY", "message": "syscall blocked" } }
```

The codes are stable across the service backend; an OOM kill from cgroup surfaces as `OOM`.

---

## 6. Agent tool surface

A single tool, registered by the runtime when the agent enables the data-analysis capability:

```ts
run_code_in_sandbox({
  command: ["python3", "-"],
  stdin:
    "import duckdb\n" +
    "df = duckdb.read_parquet('./tmp/data/sales_q1_2025/**/*.parquet').df()\n" +
    "print(df.head().to_json())",
  datasets: ["sales_q1_2025"],
  timeoutMs: 30000,
}) → SandboxOutput
```

The dataset is exposed at `./tmp/data/sales_q1_2025/` — relative to the sandbox's cwd.

Design notes:

- The tool description tells the LLM the available runtimes (`python3`, later `node`, `bash`) and pre-installed packages — this is generated from the rootfs manifest, so no drift between description and reality.
- The tool description lists currently mountable datasets (queried from the data-source layer), so the LLM picks valid names.
- The tool itself is thin — it forwards to `getActiveAdapter().run(...)`. No business logic in the tool layer.

---

## 7. Hard invariants

1. **`run` is ephemeral.** No state survives between calls. The shared Parquet cache is the only persistence; it is read-only from the sandbox's perspective.
2. **The sandbox has controlled network access.** The service backend can be configured with network access if needed for data fetching operations.
3. **Datasets are read-only mounts.** Even within a single `run`, the script cannot mutate Parquet files.
4. **Path output is masked.** Host paths never appear in `SandboxOutput.stdout` / `stderr` after `output.ts` post-processing.
5. **`command` is argv, never a shell string.** The backend constructs the final command via the shell only when the operator explicitly opts in (e.g., `["bash", "-c", "..."]`); the default is `execve`-direct.

---

## 8. Future / out-of-scope for V1

- **Remote sandbox adapter** (E2B / Daytona / AIO Sandbox). Reconsidered if a workload needs GPU / massive RAM / capabilities the rootfs cannot provide.
- **Session-level sandbox reuse** (long-lived Python REPL). Reconsidered if cold-start cost ever dominates.
- **Multi-language rootfs** (Java, Go). Switch via `SANDBOX_IMAGE` to OpenSandbox or a derived image when needed.
- **User-uploaded untrusted code.** Out of scope until a product feature requires it; would need additional isolation hardening and disabling SubprocessAdapter even in dev.
- **Network-allowed sandboxes** (`pip install` inside the jail). Currently impossible by design — see "non-goals".

---

