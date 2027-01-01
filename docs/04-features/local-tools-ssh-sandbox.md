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
| **Browser** (planned) | `packages/domains/browser` | `settings.yaml` (`browser.*`) | Website login credentials (`origins`-bound) filled by the daemon via `secretRef`; saved logins encrypted with the vault key | `browser_observe`: none; `browser_act`: standard write gate; `browser_run_code`: `high` |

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

**Dynamic Approval Rule for `run_cmd`** (`shell-policy` guard in `packages/domains/local-fs/src/guard.ts`):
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

Provides a uniform `ISandboxAdapter` for executing LLM-generated data analysis scripts (`run_code` — with mode- and binding-dependent schema hiding `language`/`packages` in `wasm` mode and hiding `datasets` when no data sources are bound), skill scripts (`run_skill_script`), and (planned) codeflow Python steps (`nango.python`). A separate zero-I/O QuickJS helper (`runQuickJsScript`, `evaluateJsAssertion`) exists for planned JS test assertions.

```mermaid
flowchart TD
    Caller["Agent (run_code) /<br/>Skills / Codeflow"] --> Pre["SecurityGateway PreCheck<br/>(Static Scan: block js bridge / syscalls)"]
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
   - **Verified On-Demand Packages**: Host downloads core runtime and allowlisted scientific wheels (`numpy`, `pandas`, `pyarrow`, `polars`, `duckdb`, `matplotlib`, `scikit-learn`, `scipy`, etc.) into `~/Nango/data/runtime/pyodide/<version>/` (`sandbox.wasm.pyodide_version`, default `314.0.8`) with SHA-256 verification against `pyodide-lock.json`. Planned: pure-Python packages missing from Pyodide's prebuilt set (`plotly`, `seaborn`; verified to work in 314.0.8) are vendored as pinned PyPI wheels with SHA-256, cached alongside the runtime, and installed offline from MEMFS via `micropip` (`deps=False`). Planned: a shared sandbox output contract for both backends (`nango.emit_chart`, `nango.emit_image`, `nango.emit_table`, automatic matplotlib figure capture under `Agg`) returning typed output refs that agents show with `render_*` tools, and explicit tiers: Pyodide is a fixed offline standard data-analysis kit, OpenSandbox handles arbitrary packages, native dependencies, and other languages. See [canvas-artifacts-sharing.md](./canvas-artifacts-sharing.md).
   - **Hard Isolation**: Zero host write access; Python `js` / `pyodide_js` / `_pyodide_core` bridge modules disabled (`sys.modules[...] = None` + static scan); JS network globals neutered; parent-polled RSS ceiling (`sandbox.wasm.max_rss_mb`, default `2048`, exit `137` / `OOM`) and wall-clock timeout (exit `124` / `TIMEOUT`) with full process-tree kill.
   - **Python Only**: Requests for `javascript` fail closed and direct the user to `opensandbox` mode.
2. **`opensandbox` (Optional — Containerized Python & JavaScript with Dynamic Packages)**:
   - Connects to an `opensandbox/server` control plane (see `docker/opensandbox/docker-compose.yaml`, configured with `runtime.execd_image` and `docker.host_ip`) running `opensandbox/code-interpreter` (`entrypoint: ["/opt/code-interpreter/code-interpreter.sh"]`).
   - **Config**: `sandbox.opensandbox.url` (default `http://127.0.0.1:8080`), `sandbox.opensandbox.image` (default `opensandbox/code-interpreter:latest`), optional `sandbox.opensandbox.api_key_ref`.
   - **Per-User Container Reuse & Per-Session Isolation**: Each user reuses a warm container (preserving installed Python packages across chats) with idle TTL renewal (`sandbox.opensandbox.ttl_min`, default `60`, max `480` = 8 hours), while each chat session gets isolated Python/JS `CodeContext`s and its own `/work/sessions/<sessionId>` working directory.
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

## 5. Browser Tools for Chat Agents (Planned)

Chat agents can operate web pages: explore a site, follow natural-language steps, check a UI, or turn a Web Auto case's `intent` / `steps` into a Playwright script that the user saves (see [testing-platform.md](./testing-platform.md)). This is a Chatbot capability. Test execution does not use it; it replays saved scripts with its own Playwright worker pool.

### 5.1 Why a Wrapper Instead of `run_cmd`
`run_cmd` could call `playwright-cli` directly, but:
- `run_cmd` is off by default (`host.shell.enabled: false`) and, once on, allows any command; browsing needs only one binary.
- The shell policy treats every non-read-only command as needing approval, so each click would prompt; a broad allow rule would also allow unrelated commands.
- Session names, output files, secrets, and cleanup would depend on the model following conventions.

The wrapper is thin: it validates arguments, calls `playwright-cli` with `execFile` (no shell), and post-processes output. It never reimplements browser features.

### 5.2 Architecture: Daemon-Owned Browser, CLI Attached
The daemon launches and owns each session's browser with the Playwright library (the same dependency as Web Auto replay). `playwright-cli` attaches to that browser for the agent's commands. The daemon keeps its own connection, which it uses for three things the CLI must not do:
- filling credentials (§5.5),
- saving and restoring login state in memory,
- the live view (§5.7).

- Package `packages/domains/browser` (`BrowserToolProvider`, namespace `browser`) with pinned `playwright` and `@playwright/cli` dependencies. The browser is Playwright Chromium (installed through `POST /api/browser/prepare`) or an installed Chrome / Edge; `GET /api/browser/status` reports readiness, as the sandbox does.
- **Control channel** (SECURITY): other local OS users must not be able to reach the browser's control endpoint. Prefer the CLI's bound-browser attach (`attach <name>`) if it uses a user-private socket. Otherwise use a loopback endpoint whose secret path is known only to the daemon. The first spike must verify this and also that the CLI and the daemon see the same pages.
- Tools are mounted only when `browser.enabled` is true and a browser is ready.
- Settings: `browser.enabled` (default `true`), `browser.channel` (`chromium` | `chrome` | `msedge`, default `chromium`), `browser.max_sessions` (default `4`). Timeouts, idle close, and output caps are code defaults.

### 5.3 Tools and Approval
Approval uses the existing two risk levels plus the write flag: a call needs approval when it is `high` risk, or when it is a write and the run is unattended or the agent lacks `allowWrites`. Tools are split so that each gets the right combination; all three set `untrustedOutput: true` because page text is untrusted and taints the run.

| Tool | Commands (allowlist, mirrored from the pinned CLI version) | Flags | Approval |
|---|---|---|---|
| `browser_observe` | look: `snapshot`, `find`, `screenshot`, `console`, `requests`, `request`; navigate: `open`, `goto`, `back`, `forward`, `reload`, tab list/new/select/close; session: `recording-start`, `recording-stop`, `highlight`, `close` | read, `low` | Never |
| `browser_act` | interact with page content: `click`, `dblclick`, `fill`, `type`, `press`, `select`, `check`, `uncheck`, `hover`, `drag`, `upload`, dialog accept/dismiss; `fill` / `type` with `secretRef` | write, `low` | Only when unattended or without `allowWrites` |
| `browser_run_code` | `run-code`, `eval` | `high` | Always (default mode) |

### 5.4 Call Path
```
browser_act({ command: "click", args: ["e12"] })
  → validate command against the allowlist; args are plain strings
    (args starting with "-" are rejected except documented flags)
  → execFile("playwright-cli", ["-s=nango-<sessionId>", "click", "e12"],
             { cwd: <session dir>, shell: false, timeout, signal })
  → SecretRedactor, size cap, return
```
- **Session binding**: the CLI session name comes from the chat session ID; the model never names sessions, and a user cannot reach another user's browser.
- **Session directory**: `~/Nango/data/browser/<userId>/<sessionId>/` holds snapshots, screenshots, and recordings. It is under the data directory, so agent file tools cannot read it. File names are set by the wrapper.
- `open` / `goto` accept only `http:` and `https:` URLs (`file:` would bypass the path jail); `upload` paths go through the Layer 1 path jail. Cloud metadata origins are blocked in the browser context (best effort: browser request blocking does not cover redirects, so cloud hosts should also enforce metadata protection at the network level).
- **Domain allowlist per session** (idea borrowed from agent-browser `--allowed-domains`): a session may be restricted to a set of origins. Once a `secretRef` fill or a restored login binds the session to a credential, navigation and sub-resource, WebSocket, and `sendBeacon` requests to origins outside the allowlist (the credential's `origins` plus any origins the user approves) are blocked, and WebRTC is disabled. This limits exfiltration of logged-in page data. It is best effort (page scripts can work around browser-level blocking while `eval` is allowed), so it complements the origin check in §5.5 and is not a network boundary.
- **Content boundaries** (SECURITY): page-sourced text (snapshots, `find`, console, request bodies) is wrapped in markers with a per-call random nonce, e.g. `<page_content nonce="…">…</page_content nonce="…">`, so the model and the run taint logic can tell page text from tool status. A page cannot predict the nonce to forge a closing marker.

### 5.5 Logging In with Credentials
Passwords stay in the `credentials` module. The agent refers to them only by logical name. Values never reach the model, argv, environment variables, files, logs, `run_event`, or any origin other than the one the credential is bound to.

1. **Credential setup**: website logins are stored as normal credentials (`basic_auth`, or single-secret fields such as API tokens) with an `origins` list, for example `["https://jira.internal"]`. Ownership rules apply as for other credentials (shared, or personal to `ownerUserId`).
2. **What the agent sees**: a prompt block lists the login credentials available to the user: logical name, fields, and origins. No values.
3. **Call**: `browser_act({ command: "fill", args: ["e5"], secretRef: "jira-bot.password" })`. Only the name is persisted in `tool.call`.
4. **Checks**:
   - the credential is visible to the calling user;
   - the target element's frame origin is in the credential's `origins` (this stops an injected page from collecting the password);
   - secret fields (password, token) may only go into `input[type=password]` so screenshots and snapshots show dots. A credential can opt out for token fields on trusted origins, and screenshots are then refused while the value is on the page.
5. **Injection without exposure**:
   - the wrapper uses the CLI to tag the element `e5` with a random nonce attribute (the command contains only the nonce);
   - the daemon's own connection resolves the value from the vault in memory and fills the element with that nonce;
   - the daemon rechecks the origin and removes the attribute.
6. **Output**: the tool returns `filled <field> from <credential>`. Later CLI output, screenshots text, and recordings go through `SecretRedactor`. In recordings, filled values become `vars.<name>`, so generated case scripts use testbed variables.
7. **MFA, CAPTCHA, SSO**: the user takes over in the live view (§5.7) and completes the login directly; the agent never sees what is typed.
8. **Reusing a login**: "save login" stores the browser context's cookies and storage through the daemon connection, encrypted with the vault key in `~/Nango/data/browser/<userId>/states/`, under a name bound to the origin. "Restore login" decrypts in memory and loads it into the context. The CLI `state-save` / `state-load` commands (plaintext files) are not exposed.

### 5.6 Output
- Text output is capped (about 8 KB); full snapshots stay in the session directory and the model narrows them with `find` or `snapshot <ref>` / `--depth`.
- `screenshot` returns a WebP image result (shown in the tool card).
- `recording-stop` returns the recorded Playwright code after redaction. The agent turns it into the case script and stages it with `propose_page_edit`; the user saves.
- A prompt block, condensed from the CLI's own skill text and pinned to its version, explains refs, snapshots, recording, and `secretRef`.

### 5.7 Lifecycle and Live View
- A browser opens on the first `open` of a chat session and closes when the session is deleted, after 15 minutes idle, or on daemon shutdown. On boot, leftover browsers from a previous process are closed. When `browser.max_sessions` is reached, `open` fails with a clear error listing the user's open sessions.
- **Live view (later, embedded in Nango)**:
  - the daemon streams the page through CDP screencast frames over the existing authenticated WebSocket, scoped to the session owner;
  - the UI shows them in a Canvas `browser` card that can be expanded;
  - "Take over" forwards the user's mouse and keyboard input through the same connection, with the agent paused until the user releases control.
  - The CLI `show` dashboard is not used: it is a separate unauthenticated HTTP server that lists every session of the OS user, so it cannot be exposed or embedded safely.

### 5.8 Engine Alternatives and Computer Use (Later)
`playwright-cli` stays the default because its recordings are Playwright code, which becomes the Web Auto case script and is replayed by the same Playwright library. The wrapper keeps the engine behind one internal interface (`command + args → text/image`, plus the daemon connection for fills, login state, and live view), so another engine can be added later without changing the tools above.

| Use | Choice | Notes |
|---|---|---|
| Chat browser tools | `playwright-cli` (default) | Records Playwright code; same stack as Web Auto replay |
| Alternative browser CLI | `vercel-labs/agent-browser` (Apache) | Same snapshot/ref model over CDP, more engines (Firefox, Lightpanda, iOS Safari); strong built-in security. It does not record Playwright code, and its auth vault would have to be bridged to `credentials` through its credential-provider plugin |
| Performance and network diagnosis | `chrome-devtools-mcp` (BSD) | Can be added later as an MCP server; disable usage statistics and CrUX lookups |
| Natural-language / vision UI and non-browser Web Auto | Midscene (MIT), Appium (Apache) | Behind `UIAutomationDriver`: Appium for scripted replay on desktop/mobile, Midscene for natural-language and vision steps in chat |
| Not adopted | browser-use, Skyvern (AGPL), Lightpanda (AGPL, no full rendering), hosted cloud browsers | Full autonomous agents overlap with Nango agents; AGPL engines are not bundled; cloud browsers conflict with local deployment |

**Computer use (desktop control)**:
- Approaches: accessibility trees (Windows UIA, macOS AX, Appium) are deterministic, cheap, and scriptable; screenshot + vision models (Claude / OpenAI / Gemini computer-use tools, UI-TARS, OmniParser) work on any UI but are slow and hard to replay. Use accessibility first and fall back to vision.
- SECURITY: desktop control runs only inside an isolated desktop sandbox (for example a trycua/cua VM or container). It never controls the daemon host on a team server. Controlling the host desktop on a personal machine requires an explicit operator setting, as with `host.shell.enabled`.
- Reuse the browser design: split observe / act / high-risk tools with the same approval rules, `secretRef` fills with the value injected by the daemon, content boundaries for on-screen text, and the Canvas live view with takeover.
- Model-native computer-use tools run through the existing LLM gateway; no extra agent framework is needed.

---

## 6. Implementation & Verification Checklist

### Already Implemented
- `LocalFsToolProvider` (`read_file`, `list_dir`, `find_files`, `grep_files`, `write_file`, `edit_file`, `run_cmd`) in [packages/domains/local-fs/src/index.ts](../../packages/domains/local-fs/src/index.ts).
- `SshToolProvider` (`run_ssh_command`, `ssh_download_file`, `ssh_upload_file`, `run_skill_script_on_ssh`) with strict host-key pinning, connection pooling, agent host/skill isolation, and shared shell guardrails in `packages/domains/ssh/`.
- `SandboxToolProvider` (`run_code`, `run_skill_script`) with `PyodideSandboxAdapter` (`wasm` default) and `OpenSandboxAdapter` (`opensandbox` mode), plus the standalone QuickJS helper, in `packages/domains/sandbox/`.

### Follow-Up Work
1. **CLI Process-Tree Hardening**:
   - Add cross-platform process-tree termination in `run_cmd` (env is already allowlisted).
2. **Async Long-Running Sandbox Jobs**:
   - Wire `AsyncToolPendingHandle` (`__asyncPending`) for long-running sandbox executions into `agent-loop.ts` and `AsyncJobPoller` with dead-PID recovery.

### Verification Gate
- **Path Jail & CLI tests**: Symlink escape and `~/Nango/data/.master.key` access blocked; `edit_file` preserves CRLF/LF; `run_cmd` auto-allows `git status`, requires approval for `rm`, strips env secrets, and kills child process tree on timeout.
- **SSH tests**: Host-key mismatch aborts before auth; `commandDeny` overrides `commandAllow` on unwrapped command; channel timeout does not drop sibling concurrent commands on pooled connection.
- **Sandbox tests**: Pyodide worker runs `pandas`/`duckdb` over IPC-injected Parquet in MEMFS with zero host filesystem write access; `js` bridge import blocked; timeout/OOM return structured errors; dead-PID async job after crash backfills `INTERRUPTED_TOOL_RESULT`.
