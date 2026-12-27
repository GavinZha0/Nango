# Local Files & CLI, SSH Hosts & Offline Code Sandbox

> **Scope**: Lean cross-platform local file tools + optional local CLI (`packages/domains/local-fs`), file-first SSH host management & controlled execution (`packages/domains/ssh`), and offline dual-mode code sandbox (`packages/domains/sandbox` — Pyodide WASM default + optional offline container).  
> **Related Specs**: [Safety Guardrails & Approval](../01-architecture/security-and-guardrails.md) · [Credentials & Auth](../01-architecture/credentials-and-auth.md) · [Skills & KB](./skills-and-kb.md) · [Long-Running Tasks](../02-kernel/long-running-tasks.md)

---

## 1. Execution Surfaces Overview

| Domain | Package | Config Source | Auth (`AuthResolver`) | Default Approval (`requiresApproval`) |
|---|---|---|---|---|
| **Local FS** | `packages/domains/local-fs` | `settings.yaml` (`authorized_paths`) + `task.workingDir` | None | Read tools: `false`; Write tools (`write_file`, `edit_file`): `true` |
| **Local CLI** | `packages/domains/local-fs` | `settings.yaml` (`host.shell.*`) | None (stripped env) | Simple read-only commands: `false`; All other commands: `true` |
| **SSH Hosts** | `packages/domains/ssh` | `~/NangoSpace/config/ssh.yaml` | `serviceType: "ssh"` (`basic_auth` / `private_key`) | `list_ssh_hosts`, `ssh_pull_file`: `false`; `run_ssh_command`, `ssh_push_file`, `run_skill_script_on_ssh`: `true` |
| **Code Sandbox** | `packages/domains/sandbox` | `settings.yaml` (`sandbox.*`) | None for WASM; optional `serviceType: "sandbox"` for container service | `false` (ephemeral, offline, read-only data mounts) |

### Team Mode Execution Baseline (`deploymentMode: "team"`)
- **`run_cmd`**: Hard-denied in Layer 1 `SecurityGateway` (unbypassable even under `approvalMode: "never"`).
- **`local-fs`**: Writes are restricted away from host paths and shared workspace control directories (`config/`, `agents/`); allow read-only shared assets or per-user scratch directories only.
- **Code Sandbox**: On a shared Linux team server, **`container` mode is recommended** over `wasm` so each concurrent run gets isolated cgroup CPU/memory limits (preventing one large analysis from OOM-killing the shared Node daemon).

---

## 2. Local Files & Local CLI (`packages/domains/local-fs`)

### 2.1 Why Dedicated File Tools + Optional `run_cmd`
Nango keeps a **lean 5-tool native file suite** separate from `run_cmd` rather than delegating file I/O to shell commands:
- **Granular Path Jail & Approval**: Read-only file tools safely run without prompts inside the Path Jail, whereas shell commands cannot reliably enforce directory boundaries.
- **Windows / macOS Parity**: Native `node:fs` avoids PowerShell 5.1 encoding quirks (UTF-8 BOM/GBK), quoting traps, missing POSIX utilities (`grep`/`sed`), and subprocess startup overhead.
- **No Built-In `download_file`**: Deferred by design—web content retrieval uses MCP (e.g. Fetch / Jina MCP), and binary downloads use native `curl` via approval-gated `run_cmd`.

### 2.2 Unified Path Jail (Single Authority)
`LocalFsToolProvider` imports `resolveRealPath()` and `isWithinRoot()` directly from `@nango/kernel` (zero duplicated jail logic):
- **Allowed roots**: `task.workingDir` (`rw`) + `grant.allowedDirs` (`rw`) + global `host.authorized_paths` (`ro` or `rw`).
- **Hard invariants**: Rejects NUL bytes, refuses symlinks (`lstat` + realpath check on nearest existing ancestor), case-insensitive comparison on Windows, and enforces the global sensitive-path denylist (`~/.nango`, `~/.ssh`, `~/.aws`, `~/.gnupg`, `.env`).

### 2.3 Lean Tool Surface (5 File Tools + 1 Optional Shell Tool)

| Tool | `requiresApproval` | Behavior & Bounds |
|---|---|---|
| `read_file` | `false` | Reads UTF-8 text by line window (`offset`, `limit`, 512 KiB budget) or `raw: true` byte window; passing a directory path returns a paginated entry listing (dropping symlinks). |
| `find_files` | `false` | Glob / name search inside authorized roots (capped entry count, ignores `.git`/`node_modules`). |
| `grep_files` | `false` | Text/regex search across UTF-8 files inside authorized roots (capped matches & byte budget). |
| `write_file` | `true` | Auto-creates missing parent directories (`mkdirSync(..., { recursive: true })`—eliminating a separate `create_folder` tool); atomic `tmp + rename` for `overwrite`, direct append for `append` (512 KiB per-call payload budget). |
| `edit_file` | `true` | Exact single-match substring replacement (or `replace_all: true`); preserves untouched line endings (CRLF/LF); atomic replace. |
| `run_cmd` | Dynamic (`false` for simple read-only; `true` otherwise) | Mounted only when `host.shell.enabled` is true. Executes in `task.workingDir` (or authorized root) with **stripped allowlisted env** (never inherits Vault secrets) and **full process-tree termination** on timeout/abort (`taskkill /T /F` on Windows; process-group `SIGTERM → SIGKILL` on macOS). |

**Dynamic Approval Rule for `run_cmd`** (registered as a `SecurityGateway` PreCheck):
- **Auto-allowed (`requiresApproval: false`)**: Single, non-chained (`;`, `&&`, `||`, `|`, `` ` ``, `$(` forbidden) read-only inspection commands (`git status`, `git diff`, `git log`, `ls`, `dir`, `pwd`, `rg`, `--version`).
- **Approval required (`requiresApproval: true`)**: Everything else.
- **Hard `deny`**: Commands referencing blocked sensitive paths (`~/.nango/.master.key`, `~/.nango/credentials.enc`).

---

## 3. SSH Hosts (`packages/domains/ssh`)

Retained as a built-in `ToolProvider` (not an external MCP sidecar) for server-side credential isolation, multi-host slug routing, strict host-key pinning, connection pooling, and tight integration with `scripts-on-ssh`.

### 3.1 File-First Config (`~/NangoSpace/config/ssh.yaml`)

```yaml
hosts:
  - name: prod-app-01                     # ^[a-z][a-z0-9_-]{0,62}$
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
4. **Connection Pool & Channel-Scoped Cancellation**: `node-ssh` / `ssh2` connections are pooled with per-host concurrency slots and idle TTL. Timeout or `AbortSignal` closes only the active `channel` / `sftp` stream without tearing down sibling concurrent calls on the shared connection.
5. **Skill Scripts over SSH (`run_skill_script_on_ssh`)**: Mounted only when an agent binds both an SSH host and a skill declaring `scripts-on-ssh`. Streams UTF-8 validated script bytes via `stdin` (`{\n<script>\n} < /dev/null\n` for `bash -s`, `python3 -` for `.py`), logs `scriptSha256`, bypasses raw command regexes for the human-reviewed script body, and still enforces approval on LLM-supplied `args`.

### 3.3 Tool Surface
- `list_ssh_hosts` (`requiresApproval: false`) — Returns bound hosts and their policy summaries.
- `run_ssh_command` (`requiresApproval: true`) — Runs a single command (`timeoutSeconds: 1–300`, per-stream output cap + `BlobStore` > 8 KB).
- `ssh_pull_file` (`requiresApproval: false`) / `ssh_push_file` (`requiresApproval: true`) — Auto-mounted only when at least one bound host sets `sftpEnabled: true`; local paths are strictly jailed via `@nango/kernel` Path Jail.
- `run_skill_script_on_ssh` (`requiresApproval: true`) — See [skills-and-kb.md](./skills-and-kb.md).

---

## 4. Offline Code Execution Sandbox (`packages/domains/sandbox`)

Provides a uniform `ISandboxAdapter` for executing LLM-generated data analysis scripts (`run_code_in_sandbox`), skill scripts (`run_skill_script`), and deterministic Workflow DAG `code` nodes.

```mermaid
flowchart TD
    Caller["Agent (run_code_in_sandbox) /<br/>Skills / Workflow DAG"] --> Pre["SecurityGateway PreCheck<br/>(Static Scan: block js bridge / syscalls)"]
    Pre --> Reg["SandboxRegistry (sandbox.mode)"]

    Reg -->|"wasm (Desktop Default)"| Wasm["WasmSandboxAdapter<br/>Node 26 --permission child + Pyodide MEMFS<br/>IPC read-only Parquet + RSS watchdog"]
    Reg -->|"opensandbox (Optional)"| Cont["OpenSandboxAdapter<br/>OpenSandbox code-interpreter<br/>Python & JS + per-session reuse"]

    Wasm & Cont --> Out["Output Masking (cwd-relative)<br/>+ BlobStore (>8 KB)"]
    Out -->|"Short (<=30s)"| Sync["Direct tool.result"]
    Out -->|"Long Analysis"| Async["AsyncToolPendingHandle → sleeping<br/>(AsyncJobPoller / dead-PID recovery)"]
```

### 4.1 Explicit Dual-Mode Backends (`sandbox.mode`)
Selected explicitly in `settings.yaml` (no silent fallback; fails closed with `BackendUnavailableError` if unavailable):

1. **`wasm` (Desktop Default — Zero Docker Dependency)**:
   - Runs **Pyodide WebAssembly** (Python) inside a fresh ephemeral **Node 26** child process launched with `--permission --allow-fs-read=<runtimeDir> --allow-fs-read=<workerDir>` and minimal env (`NODE_ENV=production` only).
   - **Verified On-Demand Packages**: Host downloads core runtime and allowlisted scientific wheels (`numpy`, `pandas`, `pyarrow`, `polars`, `duckdb`, `matplotlib`, `scikit-learn`, `scipy`, etc.) into `~/.nango/runtime/pyodide/<version>/` with SHA-256 verification against `pyodide-lock.json`.
   - **Hard Isolation**: Zero host write access; Python `js` / `pyodide_js` / `_pyodide_core` bridge modules disabled (`sys.modules[...] = None` + static scan); JS network globals neutered; parent-polled RSS ceiling (`sandbox.wasm.max_rss_mb`, default `1024`, exit `137` / `OOM`) and wall-clock timeout (exit `124` / `TIMEOUT`) with full process-tree kill.
   - **Python Only**: Requests for `javascript` fail closed and direct the user to `opensandbox` mode.
2. **`opensandbox` (Optional — Containerized Python & JavaScript with Dynamic Packages)**:
   - Connects to an `opensandbox/server` control plane (see `docker/opensandbox/docker-compose.yaml`, configured with `runtime.execd_image` and `docker.host_ip`) running `opensandbox/code-interpreter` (`entrypoint: ["/opt/code-interpreter/code-interpreter.sh"]`).
   - **Per-Session Container Reuse**: Each chat session reuses a warm container with separate Python and JavaScript `CodeContext`s and idle TTL renewal (`sandbox.opensandbox.ttl_sec`).
   - **Dynamic Package Installation**: Supports `packages[]` with per-session deduplication, preferring `uv pip install --system --break-system-packages -q` (falling back to `pip install --break-system-packages -q`) over bridge networking; static Python scan (`sandbox-hard`) is bypassed in `opensandbox` mode since container isolation enforces the boundary.

### 4.2 Uniform Contract (`ISandboxAdapter`) & Path Masking
- `command: string[]` (argv array, never a raw shell string); optional `stdin`, `datasets: string[]`, `inputFiles`, `timeoutMs`.
- **CWD-Relative Data Contract**: Declared Parquet datasets are always exposed read-only at `./tmp/data/<name>/`:
  - In `wasm` mode: host reads `.parquet` files (capped at 128 MB) and transfers buffers over IPC into Pyodide's in-memory MEMFS (`/work/tmp/data/<name>/`)—worker has zero read access to `~/.nango/cache/datasource/`.
  - In `opensandbox` mode: uploaded to `/work/tmp/data/<name>/` via the OpenSandbox files API with metadata-signature deduplication.
- **Output Masking**: `maskOutput()` rewrites any leaked host or container paths back to `./tmp/data/<name>/...` before returning; outputs > 8 KB spill automatically to `BlobStore`.

### 4.3 Async Long-Running Sandbox Jobs (Integration with Kernel)
- Fast scripts (default ≤ 30s) return `SandboxOutput` synchronously.
- Long-running data modeling jobs can return `AsyncToolPendingHandle` (`{ __asyncPending: true, provider: "sandbox:wasm", jobId }`), transitioning the task to `sleeping` to free concurrency slots while `AsyncJobPoller` monitors completion.
- **Crash Recovery**: If Nango suffers `SIGKILL`, local child processes die with it; on reboot, `AsyncJobPoller` detects the missing PID and emits `async_tool.completed` with `INTERRUPTED_TOOL_RESULT` (`isError: true`)—never blindly replaying execution.

---

## 5. Implementation & Verification Checklist

### Already Implemented
- `LocalFsToolProvider` (`read_file`, `list_dir`, `write_file`, `run_cmd`) in [packages/domains/local-fs/src/index.ts](../../packages/domains/local-fs/src/index.ts).
- `SshToolProvider` (`list_ssh_hosts`, `run_ssh_command`, `ssh_pull_file`, `ssh_push_file`, `run_skill_script_on_ssh`) with strict host-key pinning, connection pooling, agent host/skill isolation, and shared shell guardrails in `packages/domains/ssh/`.
- `SandboxToolProvider` (`run_code_in_sandbox`, `run_skill_script`) with both `PyodideSandboxAdapter` (`wasm` default), `QuickJsSandboxAdapter`, and `OpenSandboxAdapter` (`opensandbox` mode) in `packages/domains/sandbox/`.

### Follow-Up Work
1. **Local FS & Binary Approval Hardening**:
   - Add `find_files`, `grep_files`, `edit_file`; strip `process.env` and add cross-platform process-tree kill in `run_cmd`.
2. **Async Long-Running Sandbox Jobs**:
   - Wire `AsyncToolPendingHandle` (`__asyncPending`) for long-running sandbox executions into `agent-loop.ts` and `AsyncJobPoller` with dead-PID recovery.

### Verification Gate
- **Path Jail & CLI tests**: Symlink escape and `~/.nango/.master.key` access blocked; `edit_file` preserves CRLF/LF; `run_cmd` auto-allows `git status`, requires approval for `rm`, strips env secrets, and kills child process tree on timeout.
- **SSH tests**: Host-key mismatch aborts before auth; `commandDeny` overrides `commandAllow` on unwrapped command; channel timeout does not drop sibling concurrent commands on pooled connection.
- **Sandbox tests**: Pyodide worker runs `pandas`/`duckdb` over IPC-injected Parquet in MEMFS with zero host filesystem write access; `js` bridge import blocked; timeout/OOM return structured errors; dead-PID async job after crash backfills `INTERRUPTED_TOOL_RESULT`.
