/**
 * Default configuration values — single source of truth.
 *
 * Each entry defines a config key's code default, type, and
 * human-readable description. The seed function uses this to populate
 * the `config` table on first boot; the config service falls back to
 * these defaults when a key is missing from the DB.
 */

import type { ConfigValueType } from "@/lib/db/schema";
import { getDesktopDefaultCacheRoot } from "@/lib/constants/desktop-paths";
import {
  DEFAULT_GENERATIVE_UI_COMPONENTS,
  GENERATIVE_UI_CONFIG_KEY,
} from "@/lib/generative-ui/catalog";
import {
  CHAT_ATTACHMENT_IMAGE_MAX_BYTES_KEY,
  CHAT_ATTACHMENT_TEXT_MAX_BYTES_KEY,
  DEFAULT_CHAT_ATTACHMENT_IMAGE_MAX_BYTES,
  DEFAULT_CHAT_ATTACHMENT_TEXT_MAX_BYTES,
} from "@/lib/chat/attachments";

export interface ConfigDefault {
  key: string;
  value: string;
  valueType: ConfigValueType;
  description: string;
  /** Allowed values for enum-type configs. NULL = free input. */
  options?: string[];
}

export const CONFIG_DEFAULTS: readonly ConfigDefault[] = [
  // ── sandbox ───────────────────────────────────────────────────────
  { key: "sandbox.mode", value: process.env.NANGO_DESKTOP === "1" ? "wasm" : "service", valueType: "string", options: ["service", "wasm"], description: "Sandbox backend mode ('service' for external dify-sandbox container, 'wasm' for isolated Pyodide WebAssembly worker). Defaults to 'wasm' on Nango Desktop and 'service' in Docker." },
  { key: "sandbox.timeout", value: "60", valueType: "number", description: "Execution timeout in seconds" },
  { key: "sandbox.stdout_max_chars", value: "20000", valueType: "number", description: "Max stdout chars before truncation" },
  { key: "sandbox.stderr_max_chars", value: "10000", valueType: "number", description: "Max stderr chars before truncation" },
  { key: "sandbox.wasm.pyodide_version", value: "314.0.8", valueType: "string", description: "Pyodide version downloaded from jsDelivr for the WASM Python sandbox (e.g. '314.0.8'). Change this to upgrade or pin another official Pyodide release." },
  { key: "sandbox.wasm.max_rss_mb", value: "1024", valueType: "number", description: "Soft RSS memory limit in MB for the Pyodide WASM worker process (polled by parent and killed on overshoot)." },
  { key: "sandbox.wasm.auto_download", value: process.env.NANGO_DESKTOP === "1" ? "true" : "false", valueType: "boolean", description: "Automatically download the pinned Pyodide core runtime and requested scientific packages on first use when missing." },
  { key: "sandbox.wasm.packages", value: "numpy,pandas,pyarrow,pytz,polars,matplotlib,scikit-learn,duckdb,scipy,xgboost,statsmodels,pillow,networkx", valueType: "string", description: "Comma-separated allowlist of Pyodide packages (use '*' to allow all; leave empty to disallow all)." },

  // ── cache ─────────────────────────────────────────────────────────
  { key: "cache.agent_pool.ttl", value: "600", valueType: "number", description: "Agent pool TTL in seconds" },
  { key: "cache.agent_pool.max", value: "500", valueType: "number", description: "Max cached agent specs" },
  { key: "cache.skill_pool.ttl", value: "600", valueType: "number", description: "Skill pool TTL in seconds" },
  { key: "cache.skill_pool.max", value: "500", valueType: "number", description: "Max cached skill specs" },
  { key: "cache.mcp_pool.idle_timeout", value: "300", valueType: "number", description: "MCP idle timeout in seconds" },
  { key: "cache.mcp_pool.reaper_interval", value: "60", valueType: "number", description: "MCP reaper poll interval in seconds" },
  { key: "cache.credential.ttl", value: "600", valueType: "number", description: "Credential lookup TTL in seconds" },
  { key: "cache.entity_catalog.ttl", value: "600", valueType: "number", description: "Entity catalog TTL in seconds" },
  { key: "cache.entity_catalog.max", value: "100", valueType: "number", description: "Max cached entity lists" },
  { key: "cache.thread_state.max", value: "5000", valueType: "number", description: "Max cached thread states" },

  // ── datasource ────────────────────────────────────────────────────
  { key: "datasource.extract.timeout", value: "60", valueType: "number", description: "Extract timeout in seconds" },
  { key: "datasource.extract.max_rows", value: "1000000", valueType: "number", description: "Max rows per extract" },
  { key: "datasource.extract.ttl_hours", value: "24", valueType: "number", description: "Cache lifetime in hours" },
  { key: "datasource.preview.max_rows", value: "200", valueType: "number", description: "Preview row hard cap" },
  { key: "datasource.preview.max_bytes", value: "50000", valueType: "number", description: "Preview byte hard cap" },
  { key: "datasource.preview.default_rows", value: "5", valueType: "number", description: "Default preview rows" },

  // ── sql node inline-vs-cached policy ──────────────────────────────
  // Workflow SQL node decides between INLINE mode (full result
  // carried in `rows`) and CACHED mode (top-N preview + parquet
  // handle). Bounded by `datasource.preview.max_rows` upstream
  // because the SQL tool currently materialises previews through
  // the same path.
  { key: "sql.inline_max_rows", value: "200", valueType: "number", description: "Row count cap below which a workflow SQL node returns the full result inline (returned_rows == total_rows). Above this, only the top-N preview is carried in `rows` and downstream nodes must read the parquet handle via `dataset_name`." },
  { key: "sql.inline_max_bytes_mb", value: "20", valueType: "number", description: "Byte cap (MB) alongside `sql.inline_max_rows`. Reserved for future bytes-aware truncation; not yet enforced." },

  // ── ssh ────────────────────────────────────────────────────────────
  { key: "ssh.exec_timeout", value: "60", valueType: "number", description: "Command timeout in seconds" },
  { key: "ssh.connect_timeout", value: "10", valueType: "number", description: "Connection timeout in seconds" },
  { key: "ssh.max_output_bytes", value: "1048576", valueType: "number", description: "Max output per stream in bytes (1 MiB)" },
  { key: "ssh.max_command_chars", value: "20000", valueType: "number", description: "Max assembled SSH wire command length in characters" },
  { key: "ssh.max_sessions_per_server", value: "10", valueType: "number", description: "Max concurrent SSH sessions per server (matches OpenSSH MaxSessions default)" },

  // ── skill ─────────────────────────────────────────────────────────
  { key: "skill.max_file_bytes", value: "524288", valueType: "number", description: "Max single file size in bytes (512 KB)" },
  { key: "skill.max_files", value: "200", valueType: "number", description: "Max files per skill" },
  { key: "skill.max_total_bytes", value: "10485760", valueType: "number", description: "Max total size per skill in bytes (10 MB)" },

  // ── kb ────────────────────────────────────────────────────────────
  // Knowledge-base storage and read budgets. Description caps are code
  // constants (src/lib/kb/limits.ts), not keys here. `max_folders` is also the
  // only bound on how many lines a mounted collection injects into every bound
  // agent's prompt — there is no mount byte budget (docs/kb.md).
  { key: "kb.page_max_bytes", value: "262144", valueType: "number", description: "Max stored bytes for one knowledge page's content (256 KB). Mirrors skill.max_file_bytes." },
  { key: "kb.read_max_bytes", value: "65536", valueType: "number", description: "Max bytes one read_kb_page call returns (64 KB). A page is windowed by line inside this budget; totalLines and nextOffset tell the agent how much is left. Floors at 1 byte." },
  { key: "kb.max_pages", value: "50", valueType: "number", description: "Max pages per knowledge base." },
  { key: "kb.max_folders", value: "20", valueType: "number", description: "Max folders per knowledge base. A folder is a path prefix its pages share, and each one costs an injected index line in every agent that binds the knowledge base." },

  // ── host ──────────────────────────────────────────────────────────
  // `host.*` groups everything that reaches the machine Nango runs on
  // (mounted folders today, local CLIs later) rather than the network
  // or the DB. The root is a CONTAINER path — compose bind-mounts
  // ./nango_space at /nango_space, so the default works out of the
  // box; in desktop mode NANGO_DEFAULT_HOST_FILE_ROOT overrides the
  // initial seed value; blank disables host-file access.
  { key: "host.file.root", value: process.env.NANGO_DEFAULT_HOST_FILE_ROOT?.trim() || "/nango_space", valueType: "string", description: "Primary container or desktop host path that host-file tools use as the default workspace (and for relative paths, Playwright screenshots, and default shell cwd). Empty or unmounted disables the primary root." },
  { key: "host.file.extra_roots", value: "[]", valueType: "string", description: "Additional authorized local/mounted workspace directories as JSON array of {path, access: 'ro'|'rw', label?}. Agents reach files here via absolute paths; 'ro' blocks writes while keeping read/search enabled." },
  { key: "host.file.read_max_bytes", value: "1048576", valueType: "number", description: "Max bytes read_file returns per call (1 MiB), raw reads included. Larger files are streamed in line windows instead of buffered whole; a raw read pages by byte from this budget. edit_file is capped by it too. Floors at 1 byte." },
  { key: "host.file.write_max_bytes", value: "1048576", valueType: "number", description: "Max bytes one write_file call accepts — a whole file body or an appended chunk (1 MiB). edit_file checks its result against it. Floors at 1 byte." },
  { key: "host.shell.enabled", value: process.env.NANGO_DESKTOP === "1" ? "true" : "false", valueType: "boolean", description: "Enable the built-in run_local_command tool to run non-interactive commands on the local host. Nango Desktop only; Docker deployments always refuse it." },
  { key: "host.shell.timeout", value: "60", valueType: "number", description: "Default wall-clock timeout in seconds for run_local_command (1-600)." },
  { key: "host.shell.max_output_chars", value: "30000", valueType: "number", description: "Max combined stdout/stderr characters returned by run_local_command before mid-truncation." },
  { key: "host.shell.default_shell", value: "auto", valueType: "string", options: ["auto", "powershell", "cmd", "bash", "zsh", "sh"], description: "Default shell interpreter for run_local_command ('auto' selects pwsh/powershell on Windows and SHELL/zsh/bash on POSIX)." },
  { key: "host.shell.allow_any_cwd", value: process.env.NANGO_DESKTOP === "1" ? "true" : "false", valueType: "boolean", description: "Allow run_local_command to target working directories outside host.file.root (Nango's own app root and userData secrets directory remain blocked)." },
  { key: "host.shell.env_passthrough", value: "", valueType: "string", description: "Comma-separated non-sensitive host environment variable names to forward to run_local_command (e.g. HTTP_PROXY,HTTPS_PROXY,NO_PROXY,KUBECONFIG). Secret/key/token/password variables are always refused." },

  // ── download ──────────────────────────────────────────────────────
  // download_file lands bytes in the host.file.root mount, so the jail
  // and ROOT_NOT_CONFIGURED behaviour are shared with read/write_file;
  // only the network budgets live here.
  { key: "download.max_bytes", value: "209715200", valueType: "number", description: "Max bytes one download_file call may save (200 MiB). Enforced on the stream, so a lying Content-Length cannot bypass it." },
  { key: "download.allowed_extensions", value: "dsc,txt,md,csv,tsv,json,jsonl,xml,yaml,yml,toml,ini,cfg,conf,log,sql,py,js,ts,sh,html,htm,tar.gz,tgz,tar.xz,txz,tar.bz2,tbz2,tar.zst,tar.lz,zip,diff.gz,patch,src.rpm,asc,sig,sha256", valueType: "string", description: "Comma-separated destination extensions download_file may write. Matched against the whole file name, so 'tar.gz' works as an entry." },
  { key: "download.timeout", value: "600", valueType: "number", description: "Whole-operation deadline for one download_file call in seconds (redirects, headers, and body streaming included)." },
  { key: "download.max_redirects", value: "5", valueType: "number", description: "Redirect hops download_file follows. Every hop is re-checked against the address guard." },
  { key: "download.allow_private_network", value: "false", valueType: "boolean", description: "Allow download_file to reach loopback, private, link-local and cloud-metadata addresses. Off by default; enabling it removes the SSRF guard entirely." },

  // ── auth ──────────────────────────────────────────────────────────
  { key: "auth.session_expiry", value: "604800", valueType: "number", description: "Session lifetime in seconds (7 days)" },
  { key: "auth.session_refresh", value: "86400", valueType: "number", description: "Session refresh interval in seconds (1 day)" },

  // ── mcp ───────────────────────────────────────────────────────────
  { key: "mcp.discovery_timeout", value: "10", valueType: "number", description: "Tool discovery timeout in seconds" },
  { key: "mcp.stdio_discovery_timeout", value: "120", valueType: "number", description: "Stdio MCP tool discovery timeout in seconds (allows first-run npx/uvx package downloads)" },
  { key: "mcp.execution_timeout", value: "60", valueType: "number", description: "MCP tool execution timeout in seconds" },
  { key: "mcp.crop_image_for_llm", value: "true", valueType: "boolean", description: "Crop massive base64 image data in tool results before passing to LLM" },
  { key: "mcp.version_negotiation", value: "auto", valueType: "string", description: "MCP protocol version negotiation mode. 'auto' probes the server with server/discover and falls back to the legacy 2025 handshake; 'legacy' skips probing and uses the 2025 initialize sequence directly", options: ["auto", "legacy"] },
  { key: "mcp.task_poll_history_limit", value: "5", valueType: "number", description: "Max number of recent polling snapshots retained and displayed per MCP task in the test inspector" },

  // ── infrastructure ────────────────────────────────────────────────
  { key: "datasource.cache_root", value: getDesktopDefaultCacheRoot() ?? "", valueType: "string", description: "Dataset cache root path (empty = <NANGO_USER_DATA_DIR>/cache/datasource or <repoRoot>/.cache/datasource)" },

  // ── supervisor ──────────────────────────────────────────────────
  { key: "supervisor.catalog_excerpt_chars", value: "300", valueType: "number", description: "Max characters of each specialist's system prompt shown in the supervisor catalog (the 'about' field). Longer prompts are truncated with an ellipsis." },

  // ── runner ──────────────────────────────────────────────────────
  { key: "runner.sync_timeout", value: "300", valueType: "number", description: "Sync (delegate_to_agent) run timeout in seconds" },
  { key: "runner.async_timeout", value: "1800", valueType: "number", description: "Async (delegate_async / schedule) run timeout in seconds" },

  // ── agent ────────────────────────────────────────────────────────
  { key: "agent.approval_timeout", value: "300", valueType: "number", description: "Tool approval wait timeout in seconds (treat-as-rejected on expiry)" },

  // ── observability ─────────────────────────────────────────────────
  { key: "observability.langfuse.targets", value: "builtin,frontend,proxy_errors", valueType: "string", description: "Comma-separated Langfuse trace targets: builtin, frontend, proxy_errors" },

  // ── evaluation ──────────────────────────────────────────────────
  { key: "eval.threshold.excellent", value: "80", valueType: "number", description: "Score >= this is 'Excellent' (0-100)" },
  { key: "eval.threshold.pass", value: "60", valueType: "number", description: "Score >= this is 'Pass' (0-100)" },
  { key: "eval.threshold.poor", value: "40", valueType: "number", description: "Score >= this is 'Poor'; below is 'Fail' (0-100)" },
  { key: "eval.step_timeout.target", value: "300", valueType: "number", description: "Target agent turn timeout in seconds" },
  { key: "eval.step_timeout.evaluator", value: "300", valueType: "number", description: "Evaluator agent turn timeout in seconds" },
  { key: "verification.payload_max_kb", value: "32", valueType: "number", description: "Max KB to save for verification result payload" },
  { key: "mcp.test_snapshot_max_kb", value: "32", valueType: "number", description: "Max KB to save for MCP test snapshots" },

  // ── backend ────────────────────────────────────────────────────────
  { key: "backend.entity_fetch.timeout", value: "5", valueType: "number", description: "Backend entity discovery timeout in seconds" },

  // ── web search ─────────────────────────────────────────────────────
  { key: "web_search.timeout", value: "60", valueType: "number", description: "Wall-clock budget for one web_search call in seconds (all providers)" },
  { key: "web_search.searxng.language", value: "", valueType: "string", description: "SearXNG language code (empty = instance default, e.g. zh-CN)" },
  { key: "web_search.searxng.categories", value: "general", valueType: "string", description: "SearXNG categories, comma-separated (e.g. general,news)" },
  { key: "web_search.searxng.safesearch", value: "0", valueType: "string", options: ["0", "1", "2"], description: "SearXNG safe search: 0 off, 1 moderate, 2 strict" },
  { key: "web_search.searxng.include_thumbnails", value: "false", valueType: "boolean", description: "Forward SearXNG thumbnail URLs as result images (hotlinks origin sites — off by default for privacy)" },

  // ── guardrails ───────────────────────────────────────────────────
  { key: "guardrail.input_safety.enabled", value: "true", valueType: "boolean", description: "Enable input safety policy middleware (regex rules on tool arguments)" },
  { key: "guardrail.result_sanitization.enabled", value: "true", valueType: "boolean", description: "Enable tool result sanitization middleware (neutralize framework tags in external tool outputs)" },
  { key: "guardrail.loop_detection.enabled", value: "true", valueType: "boolean", description: "Enable loop detection middleware (break consecutive identical tool calls)" },
  { key: "guardrail.loop_detection.threshold", value: "3", valueType: "number", description: "Number of consecutive identical tool calls before blocking" },

  // ── generative ui ────────────────────────────────────────────────
  { key: GENERATIVE_UI_CONFIG_KEY, value: DEFAULT_GENERATIVE_UI_COMPONENTS.join(","), valueType: "string", description: "Comma-separated standard A2UI components available to agents with Generative UI enabled" },

  // ── chat attachments ─────────────────────────────────────────────
  { key: CHAT_ATTACHMENT_IMAGE_MAX_BYTES_KEY, value: String(DEFAULT_CHAT_ATTACHMENT_IMAGE_MAX_BYTES), valueType: "number", description: "Max single image attachment size in chat in bytes (default 3 MiB)" },
  { key: CHAT_ATTACHMENT_TEXT_MAX_BYTES_KEY, value: String(DEFAULT_CHAT_ATTACHMENT_TEXT_MAX_BYTES), valueType: "number", description: "Max single text/code attachment size in chat in bytes (default 256 KiB)" },
] as const;

/** Lookup map for fast default resolution. */
export const CONFIG_DEFAULTS_MAP: ReadonlyMap<string, ConfigDefault> = new Map(
  CONFIG_DEFAULTS.map((d) => [d.key, d]),
);

/**
 * Resolve the effective default value for a config entry, taking into
 * account desktop environment overrides (`NANGO_DEFAULT_HOST_FILE_ROOT`,
 * `NANGO_USER_DATA_DIR`) that may be set after module load in tests.
 */
export function resolveDefaultConfigValue(key: string): string | undefined {
  if (key === "host.file.root") {
    const fromEnv = process.env.NANGO_DEFAULT_HOST_FILE_ROOT?.trim();
    if (fromEnv && fromEnv.length > 0) return fromEnv;
  }
  if (key === "datasource.cache_root") {
    const fromDesktop = getDesktopDefaultCacheRoot();
    if (fromDesktop) return fromDesktop;
  }
  if (
    key === "host.shell.enabled" ||
    key === "host.shell.allow_any_cwd" ||
    key === "sandbox.wasm.auto_download"
  ) {
    return process.env.NANGO_DESKTOP === "1" ? "true" : "false";
  }
  if (key === "sandbox.mode") {
    return process.env.NANGO_DESKTOP === "1" ? "wasm" : "service";
  }
  return CONFIG_DEFAULTS_MAP.get(key)?.value;
}
