/**
 * Agent pipeline — Tool Risk Registry and Evaluation Engine.
 *
 * Implements risk-based tool classification, MCP annotation mapping
 * (readOnlyHint, destructiveHint, idempotentHint), and parameter-level risk
 * escalation (assessArgs for SSH/local-shell/SQL/slides).
 */

import "server-only";

import { isWriteSqlStatement } from "@/lib/data-sources/policy";
import type { McpToolCallMeta } from "./types";

export function buildMcpRiskMeta(mcp?: McpToolCallMeta): ToolRiskMeta | undefined {
  if (!mcp) return undefined;
  return {
    source: "mcp",
    mcpServerId: mcp.mcpServerId,
    rawToolName: mcp.rawToolName,
    ...(mcp.annotations?.readOnlyHint !== undefined
      ? { readOnlyHint: mcp.annotations.readOnlyHint }
      : {}),
    ...(mcp.annotations?.destructiveHint !== undefined
      ? { destructiveHint: mcp.annotations.destructiveHint }
      : {}),
    ...(mcp.annotations?.idempotentHint !== undefined
      ? { idempotentHint: mcp.annotations.idempotentHint }
      : {}),
  };
}

export type RiskLevel = "low" | "high" | "critical";
export type SideEffects = "none" | "read" | "write" | "destructive";

export interface ToolRiskMeta {
  /** Explicit origin so MCP tools never collide with built-in risk entries */
  readonly source?: "builtin" | "mcp";
  /** Original MCP tool name before agent namespacing */
  readonly rawToolName?: string;
  /** MCP Server ID for scoped risk evaluation */
  readonly mcpServerId?: string;
  /** MCP Standard Annotation: Read-only operation without side-effects */
  readonly readOnlyHint?: boolean;
  /** MCP Standard Annotation: Destructive operation (data deletion/drop/irreversible) */
  readonly destructiveHint?: boolean;
  /** MCP Standard Annotation: Idempotent operation (safe for retries) */
  readonly idempotentHint?: boolean;

  /** Declared risk level and side effects */
  readonly riskLevel?: RiskLevel;
  readonly sideEffects?: SideEffects;
}

export interface ToolRiskEvaluation {
  readonly riskLevel: RiskLevel;
  readonly sideEffects: SideEffects;
  /** True when parameter analysis dynamically escalated this call (e.g. destructive shell command). */
  readonly dynamicallyEscalated: boolean;
  readonly reason?: string;
}

export interface EvaluateToolRiskOptions {
  /** True when the target SSH server defines an explicit `commandAllow` allowlist. */
  sshHasAllowlist?: boolean;
  /** Pre-parsed SQL AST write classification from Layer 1 Pre-Check. */
  sqlIsWrite?: boolean;
}

/** Static risk definitions for Built-in tools (3 tiers: low / high / critical). */
export const BUILTIN_TOOL_RISK_MAP: ReadonlyMap<string, ToolRiskMeta> = new Map<string, ToolRiskMeta>([
  [
    "generate_echarts_config",
    { riskLevel: "low", sideEffects: "none", readOnlyHint: true },
  ],
  [
    "generate_html_page",
    { riskLevel: "low", sideEffects: "none", readOnlyHint: true },
  ],
  [
    "generate_bento_slides",
    { riskLevel: "low", sideEffects: "none", readOnlyHint: true },
  ],
  [
    "edit_bento_slides",
    { riskLevel: "low", sideEffects: "write" },
  ],
  [
    "web_search",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "get_current_datetime",
    { riskLevel: "low", sideEffects: "none", readOnlyHint: true },
  ],
  [
    "get_skill",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "list_skill_files",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "get_skill_file",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "list_ssh_hosts",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "list_kb_pages",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "read_kb_page",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "repeat_tool",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "fetch_calendar_events",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "run_code_in_sandbox",
    {
      riskLevel: "low",
      sideEffects: "write",
      // CONTRACT: guarded by static AST/regex scan + isolated container or
      // Node `--permission` Pyodide WASM worker; auto mode does not prompt.
    },
  ],
  [
    "run_skill_script",
    {
      riskLevel: "low",
      sideEffects: "write",
      // CONTRACT: reviewed skill script running inside the sandbox; auto mode
      // runs smoothly while `always` mode can still gate it cleanly.
    },
  ],
  [
    "extract_dataset_by_sql",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "run_skill_sql_script",
    {
      riskLevel: "low",
      sideEffects: "read",
      readOnlyHint: true,
      // CONTRACT: the SQL file is reviewed skill content and the shared
      // extraction path wraps it in COPY (single SELECT), so it is read-only.
    },
  ],
  [
    "read_file",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "find_files",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "grep_files",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "write_file",
    {
      riskLevel: "high",
      sideEffects: "write",
      // CONTRACT: targets the user's real mounted folder, so `auto` / `always`
      // require approval (and block headless). Admins who want an unattended
      // writer set the agent's approvalMode to `never`.
    },
  ],
  [
    "edit_file",
    {
      riskLevel: "high",
      sideEffects: "write",
    },
  ],
  [
    "move_file",
    {
      riskLevel: "high",
      sideEffects: "write",
    },
  ],
  [
    "delete_file",
    {
      riskLevel: "critical",
      sideEffects: "destructive",
      // CONTRACT: destructive removal inside the jailed workspace; requires
      // approval under `auto` / `always` and runs under `never` for scheduled
      // cleanup agents confined by `host.file.root` / `extra_roots` (`rw`).
    },
  ],
  [
    "download_file",
    {
      riskLevel: "high",
      sideEffects: "write",
    },
  ],
  [
    "create_folder",
    {
      riskLevel: "low",
      sideEffects: "write",
      // CONTRACT: mkdir is non-destructive and idempotent.
    },
  ],
  [
    "run_ssh_command",
    { riskLevel: "high", sideEffects: "write" },
  ],
  [
    "run_local_command",
    { riskLevel: "high", sideEffects: "write" },
  ],
  [
    "read_local_command_output",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true },
  ],
  [
    "stop_local_command",
    { riskLevel: "low", sideEffects: "write" },
  ],
  [
    "ssh_push_file",
    { riskLevel: "high", sideEffects: "write" },
  ],
  [
    "ssh_pull_file",
    { riskLevel: "low", sideEffects: "write" },
  ],
  [
    "create_schedule",
    { riskLevel: "high", sideEffects: "write" },
  ],
  [
    "update_schedule",
    { riskLevel: "high", sideEffects: "write" },
  ],
  [
    "delete_schedule",
    { riskLevel: "high", sideEffects: "destructive" },
  ],
  [
    "run_skill_script_on_ssh",
    {
      riskLevel: "low",
      sideEffects: "write",
      // CONTRACT: base risk is low because the script bytes are reviewed skill
      // content (not LLM-authored); dangerous LLM-supplied `args` dynamically
      // escalate to critical below.
    },
  ],
]);

const DANGEROUS_SSH_PATTERNS = [
  /(?<![\w-])rm\b/i,
  /(?<![\w-])rmi\b/i,
  /\bdelete\b/i, // Unbounded on the left to catch flags like `rsync --delete`
  /(?<![\w-])drop\b/i,
  /\btruncate\b/i,
  /\bunlink\b/i,
  /\bshred\b/i,
  /\bprune\b/i,
  /\bdown\b[^\n;|&]*(?:--volumes\b|-[a-zA-Z]*v\b)/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\b/i,
  /\bgit\s+checkout\s+--(?:\s|$)/i,
  /\bgit\s+push\b[^\n;|&]*(?:--force(?:-with-lease)?\b|-f\b)/i,
  /\bscale\b[^\n;|&]*--replicas=0\b/i,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /\bwipefs\b/i,
  /\bfdisk\b/i,
  /\bparted\b/i,
  /\bdd\b[^\n;|&]*\bof=/i,
  /\bshutdown\b/i,
  /\bpoweroff\b/i,
  /\bhalt\b/i,
  /\breboot\b/i,
  /(?<![\w-])kill\b/i,
];

const DANGEROUS_LOCAL_SHELL_PATTERNS = [
  ...DANGEROUS_SSH_PATTERNS,
  /\bRemove-Item\b/i,
  /\bClear-Content\b/i,
  /\bFormat-Volume\b/i,
  /\bStop-Computer\b/i,
  /\bRestart-Computer\b/i,
  /\bStop-Process\b/i,
  /\btaskkill\b/i,
  /(?<![\w-])(?:del|erase|rd|rmdir)\b/i,
];

// SECURITY: Reject any shell chaining, redirection, pipe, newline, or command
// substitution before downgrading a local command to low risk so writes cannot
// be smuggled behind a read-only prefix.
const SHELL_COMPOUND_OR_REDIRECT_RE = /[;|&><\r\n`]|\$\(|\$\{/;

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "describe",
  "ls-files",
  "ls-tree",
  "shortlog",
  "blame",
  "reflog",
  "grep",
  "merge-base",
  "cat-file",
  "rev-list",
  "name-rev",
  "check-ignore",
  "count-objects",
]);

const READ_ONLY_GIT_BRANCH_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "-l",
  "--list",
  "--show-current",
  "--merged",
  "--no-merged",
  "--no-color",
  "--color",
]);

const READ_ONLY_LOCAL_EXACT_OR_PREFIX_RE =
  /^(?:pwd|ls|dir|tree|whoami|hostname|uname|date|uptime|wc|file|stat|du|df|which|where|where\.exe|rg|grep|egrep|fgrep|findstr|Select-String|Get-Location|Get-ChildItem|Get-Command|Get-Date|Resolve-Path|Test-Path)(?:\s|$)/i;

const READ_ONLY_VERSION_CLI_RE =
  /^(?:(?:node|npm|pnpm|yarn|npx|deno|bun|python|python3|py|pip|pip3|uv|uvx|git|gh|docker|podman|kubectl|helm|go|rustc|cargo|java|javac|mvn|gradle|dotnet|ruby|php|gcc|clang|make|cmake|brew|pwsh|powershell|bash|zsh|curl|wget|ffmpeg|jq|rg|fd|sqlite3|psql)(?:\.exe)?\s+(?:--version|-V|version)|(?:node|npm|pnpm|yarn|npx|deno|bun|rustc|cargo)(?:\.exe)?\s+-v|command\s+-v\s+[\w.+-]+)$/i;

function isReadOnlyGitCommand(tokens: string[]): boolean {
  // Strip safe global flags before the git subcommand (e.g. `git -C repo status`).
  let idx = 1;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === "--no-pager" || tok === "-P") {
      idx += 1;
    } else if (tok === "-C" && idx + 1 < tokens.length) {
      idx += 2;
    } else {
      break;
    }
  }
  const sub = tokens[idx]?.toLowerCase();
  if (!sub) return false;

  const rest = tokens.slice(idx + 1);
  if (rest.some((arg) => arg === "--output" || arg.startsWith("--output="))) {
    return false;
  }
  if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return true;
  if (sub === "branch") {
    return rest.every(
      (arg) =>
        READ_ONLY_GIT_BRANCH_FLAGS.has(arg) ||
        arg.startsWith("--sort=") ||
        arg.startsWith("--format=") ||
        arg.startsWith("--color="),
    );
  }
  if (sub === "tag") {
    return rest.length === 0 || rest[0] === "-l" || rest[0] === "--list";
  }
  if (sub === "remote") {
    return (
      rest.length === 0 ||
      rest[0] === "-v" ||
      rest[0] === "--verbose" ||
      rest[0] === "show" ||
      rest[0] === "get-url"
    );
  }
  if (sub === "stash") {
    return rest[0] === "list" || rest[0] === "show";
  }
  if (sub === "config") {
    return (
      rest[0] === "--get" ||
      rest[0] === "--get-all" ||
      rest[0] === "--get-regexp" ||
      rest[0] === "-l" ||
      rest[0] === "--list"
    );
  }
  return false;
}

/**
 * Conservative read-only classifier for `run_local_command`.
 * Returns true only for single, non-chained inspection commands with no side effects.
 */
export function isReadOnlyLocalCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (SHELL_COMPOUND_OR_REDIRECT_RE.test(trimmed)) return false;
  if (DANGEROUS_LOCAL_SHELL_PATTERNS.some((p) => p.test(trimmed))) return false;

  if (READ_ONLY_VERSION_CLI_RE.test(trimmed)) return true;
  if (READ_ONLY_LOCAL_EXACT_OR_PREFIX_RE.test(trimmed)) return true;

  const tokens = trimmed.split(/\s+/);
  if (tokens[0] && /^git(?:\.exe)?$/i.test(tokens[0])) {
    return isReadOnlyGitCommand(tokens);
  }
  return false;
}

/**
 * Evaluate the effective risk and approval requirement for a tool call.
 * Combines static metadata, MCP standard annotations, and parameter-level
 * dynamic escalation (SSH/local-shell/SQL/slides).
 */
export function evaluateToolRisk(
  toolName: string,
  args?: unknown,
  meta?: ToolRiskMeta,
  opts?: EvaluateToolRiskOptions,
): ToolRiskEvaluation {
  const isMcp = meta?.source === "mcp" || Boolean(meta?.mcpServerId);
  // 1. Built-in tool lookup (never match MCP tools against built-in names)
  const builtinMeta = isMcp ? undefined : BUILTIN_TOOL_RISK_MAP.get(toolName);
  const effectiveMeta: ToolRiskMeta = {
    ...builtinMeta,
    ...meta,
  };

  let riskLevel: RiskLevel = effectiveMeta.riskLevel ?? "low";
  let sideEffects: SideEffects = effectiveMeta.sideEffects ?? "write";
  let dynamicallyEscalated = false;
  let reason: string | undefined;

  // When an SSH host explicitly narrows allowed commands via `commandAllow`,
  // non-dangerous commands drop to `low` so safe allowlisted commands run
  // smoothly in `auto` mode while destructive patterns still escalate to `critical`.
  if (!isMcp && toolName === "run_ssh_command" && opts?.sshHasAllowlist) {
    riskLevel = "low";
    reason = "SSH host has explicit commandAllow allowlist";
  }

  // 2. Resolve MCP standard annotations if present
  if (effectiveMeta.destructiveHint === true) {
    riskLevel = "critical";
    sideEffects = "destructive";
    reason = "MCP destructiveHint is true";
  } else if (effectiveMeta.readOnlyHint === true) {
    riskLevel = "low";
    sideEffects = effectiveMeta.sideEffects ?? "read";
    reason = "MCP readOnlyHint is true";
  } else if (!builtinMeta && !meta?.riskLevel) {
    // Unannotated third-party MCP tool defaults to low risk (rely on MCP
    // destructiveHint or agent `always` mode when stricter gating is wanted).
    riskLevel = "low";
    sideEffects = "write";
    reason = "unannotated tool defaults to low risk";
  }

  // 3. Dynamic parameter analysis (assessArgs) for built-in SSH/local-shell/SQL/slides tools
  if (!isMcp && toolName === "run_ssh_command" && args && typeof args === "object") {
    const cmd = (args as { command?: unknown }).command;
    if (typeof cmd === "string" && DANGEROUS_SSH_PATTERNS.some((p) => p.test(cmd))) {
      riskLevel = "critical";
      sideEffects = "destructive";
      dynamicallyEscalated = true;
      reason = "SSH command contains dangerous operation";
    }
  } else if (!isMcp && toolName === "run_local_command" && args && typeof args === "object") {
    const cmd = (args as { command?: unknown }).command;
    if (typeof cmd === "string" && DANGEROUS_LOCAL_SHELL_PATTERNS.some((p) => p.test(cmd))) {
      riskLevel = "critical";
      sideEffects = "destructive";
      dynamicallyEscalated = true;
      reason = "Local shell command contains dangerous operation";
    } else if (typeof cmd === "string" && isReadOnlyLocalCommand(cmd)) {
      riskLevel = "low";
      sideEffects = "read";
      reason = "Read-only local shell inspection command";
    }
  } else if (!isMcp && toolName === "run_skill_script_on_ssh" && args && typeof args === "object") {
    // SECURITY: Only scan the LLM-supplied `args` array, never the reviewed
    // script text. Reviewed scripts legitimately contain words like `rm`
    // (e.g. removing scratch containers) that DANGEROUS_SSH_PATTERNS would match.
    const argsArr = (args as { args?: unknown }).args;
    if (
      Array.isArray(argsArr) &&
      argsArr.some(
        (a) => typeof a === "string" && DANGEROUS_SSH_PATTERNS.some((p) => p.test(a)),
      )
    ) {
      riskLevel = "critical";
      sideEffects = "destructive";
      dynamicallyEscalated = true;
      reason = "SSH skill script argument contains dangerous operation";
    }
  } else if (!isMcp && toolName === "extract_dataset_by_sql") {
    const isWrite =
      opts?.sqlIsWrite !== undefined
        ? opts.sqlIsWrite
        : args &&
            typeof args === "object" &&
            typeof (args as { sql_text?: unknown }).sql_text === "string"
          ? isWriteSqlStatement((args as { sql_text: string }).sql_text)
          : false;
    if (isWrite) {
      riskLevel = "high";
      sideEffects = "write";
      dynamicallyEscalated = true;
      reason = "SQL query contains write operation";
    }
  } else if (!isMcp && toolName === "edit_bento_slides") {
    let action: unknown;
    if (args && typeof args === "object") {
      action = (args as { action?: unknown }).action;
    } else if (typeof args === "string") {
      try {
        const parsed = JSON.parse(args);
        if (parsed && typeof parsed === "object") {
          action = (parsed as { action?: unknown }).action;
        }
      } catch {
        // Ignore unparseable JSON args
      }
    }
    if (action === "delete") {
      riskLevel = "high";
      sideEffects = "destructive";
      dynamicallyEscalated = true;
      reason = "Deleting slides from presentation";
    }
  }

  return {
    riskLevel,
    sideEffects,
    dynamicallyEscalated,
    reason,
  };
}
