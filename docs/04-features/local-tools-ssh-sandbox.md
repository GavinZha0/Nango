# Local Files & CLI, SSH Hosts & Offline Code Sandbox

> **Scope**: Lean cross-platform local file tools + optional local CLI (`packages/domains/local-fs`), file-first SSH host management & controlled execution (`packages/domains/ssh`), and offline dual-mode code sandbox (`packages/domains/sandbox` — Pyodide WASM default + optional OpenSandbox container).  
> **Status**: Implemented — `read_file` (with 1-based line numbers), `list_dir` (recursive), `find_files`, `grep_files`, `write_file`, `edit_file`, `run_cmd` (full output bounded by `ToolInvoker`); SSH tools (`run_ssh_command`, `run_skill_script_on_ssh`, `ssh_download_file`, `ssh_upload_file`) with host-key pinning & pooling; `run_code` / `run_skill_script` on Pyodide `wasm` or `opensandbox`. Planned — process-tree termination for `run_cmd`, async long-running sandbox jobs, team execution baseline.  
> **Related Specs**: [Safety Guardrails & Approval](../01-architecture/security-and-guardrails.md) · [Credentials & Auth](../01-architecture/credentials-and-auth.md) · [Skills & KB](./skills-and-kb.md) · [Long-Running Tasks](../02-kernel/long-running-tasks.md)

---

## 1. Execution Surfaces Overview

| Domain | Package | Config Source | Auth (`AuthResolver`) | Default Approval (`requiresApproval`) |
|---|---|---|---|---|
| **Local FS** | `packages/domains/local-fs` | `settings.yaml` (`host.authorized_paths`) + `task.workingDir` | None | Read tools: none; `write_file` (`isWrite`): standard write gate |
| **Local CLI** | `packages/domains/local-fs` | `settings.yaml` (`host.shell.enabled`, `host.shell.default_shell`) | None (allowlisted env) | Non-read-only commands: approval (`shell-policy` guard); read-only commands: standard write gate (`run_cmd` is `isWrite`) |
| **SSH Hosts** | `packages/domains/ssh` | `~/Nango/space/config/ssh.yaml` | `serviceType: "ssh"` (`basic_auth` / `private_key`) | `run_ssh_command` (`isWrite: true, riskLevel: high`): dynamic (`shell-policy` guard downgrades read-only & allowed → allow, else approval); `ssh_download_file`: write gate (writes locally); `ssh_upload_file`, `run_skill_script_on_ssh`: `high` |
| **Code Sandbox** | `packages/domains/sandbox` | `settings.yaml` (`sandbox.*`) | None for WASM; optional `sandbox.opensandbox.api_key_ref` vault credential for OpenSandbox | none (static-scan hard guard in `wasm` mode) |

### Team Server Execution Baseline (Planned)
There is no `deploymentMode` switch; capabilities are configuration-driven. Recommended/planned baseline for shared team servers:
- **`run_cmd`**: Disabled by default via `host.shell.enabled: false`; planned Layer 1 hard-deny option.
- **`local-fs`**: Writes are restricted away from host paths and shared workspace control directories (`config/`, `agents/`); allow read-only shared assets or per-user scratch directories only.
- **Code Sandbox**: On a shared Linux team server, **`opensandbox` mode is recommended** over `wasm` so each concurrent run gets isolated cgroup CPU/memory limits (preventing one large analysis from OOM-killing the shared Node daemon).

---

## 2. Local Files & Local CLI (`packages/domains/local-fs`)

### 2.1 Why Dedicated File Tools + Optional `run_cmd`
Nango keeps a **lean native file suite** (3 tools today, 5 planned) separate from `run_cmd` rather than delegating file I/O to shell commands:
- **Granular Path Jail & Approval**: Read-only file tools safely run without prompts inside the Path Jail, whereas shell commands cannot reliably enforce directory boundaries.
- **Windows / macOS Parity**: Native `node:fs` avoids PowerShell 5.1 encoding quirks (UTF-8 BOM/GBK), quoting traps, missing POSIX utilities (`grep`/`sed`), and subprocess startup overhead.
- **No Built-In `download_file`**: Deferred by design—web content retrieval uses MCP (e.g. Fetch / Jina MCP), and binary downloads use native `curl` via approval-gated `run_cmd`.

### 2.2 Unified Path Jail
`LocalFsToolProvider` resolves real paths (realpath of the nearest existing ancestor) before every check (planned: import shared jail helpers from `@nango/kernel` instead of local copies):
- **Allowed roots**: `task.workingDir` (or the `~/Nango/space/` default root, `rw`) + global `host.authorized_paths` (`ro` or `rw`).
- **Hard invariants**: Symlink escapes resolved via realpath, case-insensitive comparison on Windows, and the sensitive-path denylist (`~/Nango/data` / `--data-dir`, `~/.nango`, `~/.ssh`, `~/.aws`, `~/.gnupg`); `SecurityGateway` additionally denies `run_cmd` commands referencing these paths, `.master.key`, or `credentials.enc`.

### 2.3 Lean Tool Surface

| Tool | Approval | Behavior & Bounds |
|---|---|---|
| `read_file` | none | Reads UTF-8 text by line window (`offset` 1-based, `limit` default 200, max 1000, `lineNumbers` default `true`). |
| `list_dir` | none | Lists directory entries (`name`, `path`, `type: dir/file`, `size`, `mtime`) with optional `depth` (default 1, max 5) and `limit` (default 200); skips blocked paths, `node_modules`, and `.git`. |
| `find_files` | none | Glob search (`pattern`, optional `path`, `limit` default 200) inside authorized roots, symlink-safe via Path Jail, sorted by path. |
| `grep_files` | none | Regex content search (`pattern`, optional `path`, `glob`, `ignoreCase`, `limit` default 100) across UTF-8 files ≤ 2 MB inside authorized roots (skips binary files, `node_modules`, `.git`; caps lines at 300 chars). |
| `write_file` | write gate (`isWrite`) | Auto-creates missing parent directories (eliminating a separate `create_folder` tool); atomic `tmp + rename` for `overwrite`, direct append for `append`. |
| `edit_file` | write gate (`isWrite`) | Exact single-match substring replacement (`oldText`, `newText`, optional `replaceAll: true`); atomic replace returning `{ path, replacements, snippet }`. |
| `run_cmd` | Dynamic (see below) | Mounted only when `host.shell.enabled` is true (default `false`). Runs via `host.shell.default_shell` (`auto` → `/bin/sh -lc`, or PowerShell on Windows) in `task.workingDir` (or optional `cwd` inside a writable root) with an **allowlisted env** (`PATH`, `HOME`, locale, temp dirs, …; never Vault secrets), the agent `toolTimeoutSec` timeout, and an 8 MB `maxBuffer` safety cap; returns full `{ exitCode, stdout, stderr, durationMs }` for `ToolInvoker` to externalize to `BlobStore` with head+tail preview (`read_tool_output`). Planned: full process-tree termination on timeout/abort (`taskkill /T /F` on Windows; process-group `SIGTERM → SIGKILL` on POSIX). |

**Dynamic Approval Rule for `run_cmd`** (`shell-policy` guard in `packages/runtime/src/guardrails/index.ts`):
- **Read-only**: Commands recognized by `isBuiltinReadOnlyCommand` (`packages/shared/src/guardrails/shell.ts`, e.g. `git status`, `git diff`, `git log`, `ls`, `pwd`, `find` without `-exec`/`-delete`) pass the policy guard; the standard write gate then still applies because `run_cmd` is `isWrite` (no prompt only when the agent has `allowWrites: true` and the run is attended).
- **Approval required**: Everything else, under `approvalMode: auto`.
- **Hard `deny`**: Commands referencing blocked sensitive paths (`~/Nango/data`, `~/.nango`, `.master.key`, `credentials.enc`, `~/.ssh`, `~/.aws`, `~/.gnupg`).

---

## 3. SSH Hosts (`packages/domains/ssh`)

Retained as a built-in `ToolProvider` (not an external MCP sidecar) for server-side credential isolation, multi-host slug routing, strict host-key pinning, connection pooling, and tight integration with `scripts-on-ssh`.

### 3.1 File-First Config (`~/Nango/space/config/ssh.yaml`)

```yaml
hosts:
  - id: prod-app-01
    name: prod-app-01
    enabled: true
    description: "Production API node (read-only diagnostics)"
    host: "10.0.12.45"
    port: 22
    credentialRef: "ssh-prod-app-01"      # Logical name, serviceType="ssh" (basic_auth | private_key)
    knownHostFingerprint: "SHA256:..."    # Pinned via editor "Verify Connection"
    loginShell: true                      # Wraps in bash -lc '...' with POSIX single-quote escaping
    sftpEnabled: false
    commandAllow:
      - "^(uptime|df|free|ps|journalctl|systemctl status)\\b"
    commandDeny:
      - "\\b(rm\\s+-rf|mkfs|shutdown|reboot|dd\\s+if=)\\b"
```

### 3.2 Security & Reliability Invariants
1. **Strict Host-Key Pinning**: At runtime, `hostVerifier` compares the offered key's SHA-256 fingerprint against `knownHostFingerprint` **before authentication**—mismatch aborts immediately so passwords/keys are never sent to an unknown host (no runtime TOFU). The UI editor provides a "Verify Connection" button to capture the initial fingerprint; clicking Save is the explicit trust anchor.
2. **Credential Isolation**: `AuthResolver` resolves `basic_auth` (`username` + `password`) or `private_key` (`username` + PEM + optional `passphrase`) strictly at the `ssh2` handshake. Neither `username` nor secrets appear in tool results, `run_event`, or logs.
3. **Policy Evaluation Order**: `commandDeny` always overrides `commandAllow`, evaluated against the **original unwrapped command** before `loginShell` wrapping (`bash -lc '...'`).
4. **Connection Pool & Channel-Scoped Cancellation**: `ssh2` connections are pooled with per-host concurrency slots and idle TTL. Timeout or `AbortSignal` closes only the active `channel` / `sftp` stream without tearing down sibling concurrent calls on the shared connection.
5. **Skill Scripts over SSH (`run_skill_script_on_ssh`)**: Mounted only when an agent binds both an SSH host and a skill declaring `scripts-on-ssh`. Streams UTF-8 validated script bytes via `stdin` (`{\n<script>\n} < /dev/null\n` for `bash -s`, `python3 -` for `.py`), logs `scriptSha256`, bypasses raw command regexes for the human-reviewed script body, and still enforces approval on LLM-supplied `args`.

### 3.3 Tool Surface
Bound hosts and their policy summaries are injected into the system prompt via `SshToolProvider.promptBlocks()` (`## Available SSH Hosts`):
- `run_ssh_command` (`isWrite: true, riskLevel: high`; `shell-policy` guard dynamically downgrades read-only commands allowed by `commandAllow`/`commandDeny` to `allow`, others require approval) — Runs a single command using the agent's `toolTimeoutSec` timeout (512 KB stream safety cap + `ToolInvoker` `BlobStore` externalization).
- `ssh_download_file` (`isWrite`, low risk) / `ssh_upload_file` (`isWrite`, high risk) — Auto-mounted only when at least one bound host sets `sftpEnabled: true`; local paths are strictly jailed via `@nango/kernel` Path Jail.
- `run_skill_script_on_ssh` (`isWrite`, high risk, takes `skill`, `path`, `hostId`, `args?`) — See [skills-and-kb.md](./skills-and-kb.md).

---

## 4. Offline Code Execution Sandbox (`packages/domains/sandbox`)

Provides a uniform `ISandboxAdapter` for executing LLM-generated data analysis scripts (`run_code` — with mode- and binding-dependent schema hiding `language`/`packages` in `wasm` mode and hiding `datasets` when no data sources are bound), skill scripts (`run_skill_script`), and (planned) deterministic Workflow DAG `code` nodes. A separate zero-I/O QuickJS helper (`runQuickJsScript`, `evaluateJsAssertion`) exists for planned JS test assertions.

```mermaid
flowchart TD
    Caller["Agent (run_code_in_sandbox) /<br/>Skills / Workflow DAG"] --> Pre["SecurityGateway PreCheck<br/>(Static Scan: block js bridge / syscalls)"]
    Pre --> Reg["SandboxToolProvider.getAdapter (sandbox.mode)"]

    Reg -->|"wasm (Default)"| Wasm["PyodideSandboxAdapter<br/>Node 26 --permission child + Pyodide MEMFS<br/>IPC read-only Parquet + RSS watchdog"]
    Reg -->|"opensandbox (Optional)"| Cont["OpenSandboxAdapter<br/>OpenSandbox code-interpreter<br/>Python & JS + per-session reuse"]

    Wasm & Cont --> Out["Output Masking (cwd-relative)<br/>+ BlobStore (>8 KB)"]
    Out -->|"Short (<=30s)"| Sync["Direct tool.result"]
    Out -->|"Long Analysis (Planned)"| Async["AsyncToolPendingHandle → sleeping<br/>(AsyncJobPoller / dead-PID recovery)"]
```

### 4.1 Explicit Dual-Mode Backends (`sandbox.mode`)
Selected explicitly in `settings.yaml` (no silent fallback between backends):

1. **`wasm` (Default — Zero Docker Dependency)**:
   - Runs **Pyodide WebAssembly** (Python) inside a fresh ephemeral **Node 26** child process launched with `--permission --allow-fs-read=<runtimeDir> --allow-fs-read=<workerDir>` and minimal env (`NODE_ENV=production` only).
   - **Verified On-Demand Packages**: Host downloads core runtime and allowlisted scientific wheels (`numpy`, `pandas`, `pyarrow`, `polars`, `duckdb`, `matplotlib`, `scikit-learn`, `scipy`, etc.) into `~/Nango/data/runtime/pyodide/<version>/` (`sandbox.wasm.pyodide_version`, default `314.0.8`) with SHA-256 verification against `pyodide-lock.json`.
   - **Hard Isolation**: Zero host write access; Python `js` / `pyodide_js` / `_pyodide_core` bridge modules disabled (`sys.modules[...] = None` + static scan); JS network globals neutered; parent-polled RSS ceiling (`sandbox.wasm.max_rss_mb`, default `2048`, exit `137` / `OOM`) and wall-clock timeout (exit `124` / `TIMEOUT`) with full process-tree kill.
   - **Python Only**: Requests for `javascript` fail closed and direct the user to `opensandbox` mode.
2. **`opensandbox` (Optional — Containerized Python & JavaScript with Dynamic Packages)**:
   - Connects to an `opensandbox/server` control plane (see `docker/opensandbox/docker-compose.yaml`, configured with `runtime.execd_image` and `docker.host_ip`) running `opensandbox/code-interpreter` (`entrypoint: ["/opt/code-interpreter/code-interpreter.sh"]`).
   - **Config**: `sandbox.opensandbox.url` (default `http://127.0.0.1:8080`), `sandbox.opensandbox.image` (default `opensandbox/code-interpreter:latest`), optional `sandbox.opensandbox.api_key_ref`.
   - **Per-Session Container Reuse**: Each chat session reuses a warm container with separate Python and JavaScript `CodeContext`s and idle TTL renewal (`sandbox.opensandbox.ttl_sec`, default `900`).
   - **Dynamic Package Installation**: Supports `packages[]` with per-session deduplication, preferring `uv pip install --system --break-system-packages -q` (falling back to `pip install --break-system-packages -q`) over bridge networking; static Python scan (`sandbox-hard`) is bypassed in `opensandbox` mode since container isolation enforces the boundary.

### 4.2 Uniform Contract (`ISandboxAdapter`) & Path Masking
- `SandboxInput`: `code`, optional `language` (`python` | `javascript`), `packages`, `datasets: string[]`, `params`, `inputFiles`, `timeoutMs`, `maxMemoryMb`, `sessionId`, `userId`, `signal`. `SandboxOutput`: `stdout`, `stderr` (64 KB stream caps), `exitCode`, `durationMs`, `truncated`, `termination`, `emittedValues` (via `nango.emit(...)`).
- **CWD-Relative Data Contract**: Declared Parquet datasets are always exposed read-only at `./tmp/data/<name>/`:
  - In `wasm` mode: host reads `.parquet` files (capped at 128 MB) and transfers buffers over IPC into Pyodide's in-memory MEMFS (`/work/tmp/data/<name>/`)—worker has zero read access to `~/Nango/data/cache/datasource/`.
  - In `opensandbox` mode: uploaded to `/work/tmp/data/<name>/` via the OpenSandbox files API with metadata-signature deduplication.
- **Output Masking**: `maskSandboxOutput()` rewrites any leaked host or container paths back to `./tmp/data/<name>/...` before returning; outputs > 8 KB spill automatically to `BlobStore`.

### 4.3 Async Long-Running Sandbox Jobs (Planned)
- Fast scripts (default ≤ 30s) return `SandboxOutput` synchronously.
- Long-running data modeling jobs can return `AsyncToolPendingHandle` (`{ __asyncPending: true, provider: "sandbox:wasm", jobId }`), transitioning the task to `sleeping` to free concurrency slots while `AsyncJobPoller` monitors completion.
- **Crash Recovery**: If Nango suffers `SIGKILL`, local child processes die with it; on reboot, `AsyncJobPoller` detects the missing PID and emits `async_tool.completed` with `INTERRUPTED_TOOL_RESULT` (`isError: true`)—never blindly replaying execution.

---

## 5. Implementation & Verification Checklist

### Already Implemented
- `LocalFsToolProvider` (`read_file`, `list_dir`, `write_file`, `run_cmd`) in [packages/domains/local-fs/src/index.ts](../../packages/domains/local-fs/src/index.ts).
- `SshToolProvider` (`list_ssh_hosts`, `run_ssh_command`, `ssh_pull_file`, `ssh_push_file`, `run_skill_script_on_ssh`) with strict host-key pinning, connection pooling, agent host/skill isolation, and shared shell guardrails in `packages/domains/ssh/`.
- `SandboxToolProvider` (`run_code_in_sandbox`, `run_skill_script`) with `PyodideSandboxAdapter` (`wasm` default) and `OpenSandboxAdapter` (`opensandbox` mode), plus the standalone QuickJS helper, in `packages/domains/sandbox/`.

### Follow-Up Work
1. **Local FS & Binary Approval Hardening**:
   - Add `find_files`, `grep_files`, `edit_file`; add cross-platform process-tree termination in `run_cmd` (env is already allowlisted).
2. **Async Long-Running Sandbox Jobs**:
   - Wire `AsyncToolPendingHandle` (`__asyncPending`) for long-running sandbox executions into `agent-loop.ts` and `AsyncJobPoller` with dead-PID recovery.

### Verification Gate
- **Path Jail & CLI tests**: Symlink escape and `~/Nango/data/.master.key` access blocked; `edit_file` preserves CRLF/LF; `run_cmd` auto-allows `git status`, requires approval for `rm`, strips env secrets, and kills child process tree on timeout.
- **SSH tests**: Host-key mismatch aborts before auth; `commandDeny` overrides `commandAllow` on unwrapped command; channel timeout does not drop sibling concurrent commands on pooled connection.
- **Sandbox tests**: Pyodide worker runs `pandas`/`duckdb` over IPC-injected Parquet in MEMFS with zero host filesystem write access; `js` bridge import blocked; timeout/OOM return structured errors; dead-PID async job after crash backfills `INTERRUPTED_TOOL_RESULT`.
