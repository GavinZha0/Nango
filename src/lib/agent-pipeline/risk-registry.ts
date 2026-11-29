/**
 * Agent pipeline — Tool Risk Registry and Evaluation Engine.
 *
 * Implements N1-B.1 risk-based tool classification, MCP annotation mapping
 * (readOnlyHint, destructiveHint, idempotentHint), parameter-level risk
 * escalation (assessArgs for SSH/SQL), and fail-closed / lenient MCP default policy.
 *
 * See docs/architecture-improvements.md "P1 — Safety Guardrails".
 */

import "server-only";

import { getToolRiskOverride } from "./guardrail-service";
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

export type RiskLevel = "low" | "medium" | "high" | "critical";
export type SideEffects = "none" | "read" | "write" | "destructive";
export type McpDefaultPolicy = "lenient" | "annotation" | "require";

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

  /** Platform Extension: Is this tool allowed to run in headless/scheduled mode? */
  readonly headlessAllowed?: boolean;

  /** Declared risk level and side effects */
  readonly riskLevel?: RiskLevel;
  readonly sideEffects?: SideEffects;
}

export interface ToolRiskEvaluation {
  readonly riskLevel: RiskLevel;
  readonly sideEffects: SideEffects;
  readonly requiresApproval: boolean;
  readonly headlessAllowed: boolean;
  readonly reason?: string;
}

/** Static risk definitions for Built-in tools co-located with tool definitions. */
export const BUILTIN_TOOL_RISK_MAP: ReadonlyMap<string, ToolRiskMeta> = new Map<string, ToolRiskMeta>([
  [
    "generate_echarts_config",
    { riskLevel: "low", sideEffects: "none", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "generate_html_page",
    { riskLevel: "low", sideEffects: "none", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "generate_bento_slides",
    { riskLevel: "low", sideEffects: "none", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "edit_bento_slides",
    { riskLevel: "low", sideEffects: "write", headlessAllowed: true },
  ],
  [
    "web_search",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "get_current_datetime",
    { riskLevel: "low", sideEffects: "none", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "get_skill",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "list_skill_files",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "get_skill_file",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "list_ssh_hosts",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true, headlessAllowed: true },
  ],
  // Without these two entries an unannotated tool defaults to `medium` /
  // `write`, which under a `require` approval policy denies them headless —
  // see docs/kb.md.
  [
    "list_kb_pages",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "read_kb_page",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "repeat_tool",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "run_code_in_sandbox",
    { riskLevel: "high", sideEffects: "write", headlessAllowed: true },
  ],
  [
    "run_skill_script",
    { riskLevel: "high", sideEffects: "write", headlessAllowed: true },
  ],
  [
    "extract_dataset_by_sql",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "run_skill_sql_script",
    {
      riskLevel: "low",
      sideEffects: "read",
      readOnlyHint: true,
      headlessAllowed: true,
      // CONTRACT: the SQL file is reviewed skill content and the shared
      // extraction path wraps it in COPY (single SELECT), so it is read-only.
    },
  ],
  [
    "read_file",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "find_files",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "grep_files",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "write_file",
    {
      riskLevel: "high",
      sideEffects: "write",
      headlessAllowed: false,
      // CONTRACT: headlessAllowed=false means G20 Headless Deny blocks this
      // tool for scheduled/async runs even though it is a plain file write —
      // the target is the user's real mounted folder, not a sandbox. Admins
      // who want a scheduled writer raise it via a tool risk override.
    },
  ],
  [
    "edit_file",
    {
      riskLevel: "high",
      sideEffects: "write",
      headlessAllowed: false,
      // CONTRACT: same posture as write_file — a substring replace rewrites
      // the same real files, so it must not run unattended under the
      // default policy either. It is auto-mounted beside write_file and so
      // has no toggle of its own to override.
    },
  ],
  [
    "move_file",
    {
      riskLevel: "high",
      sideEffects: "write",
      headlessAllowed: false,
      // CONTRACT: same posture as write_file — moves/renames real files
      // in the mounted folder, so it requires approval and is denied headless.
    },
  ],
  [
    "delete_file",
    {
      riskLevel: "critical",
      sideEffects: "destructive",
      headlessAllowed: false,
      // CONTRACT: destructive removal in the user's real mounted folder;
      // always requires approval and is blocked in headless/scheduled runs.
    },
  ],
  [
    "download_file",
    {
      riskLevel: "high",
      sideEffects: "write",
      headlessAllowed: false,
      // CONTRACT: same posture as write_file (it lands bytes in the user's
      // real folder) plus an outbound request, so it never runs unattended
      // under the default policy either.
    },
  ],
  [
    "create_folder",
    {
      riskLevel: "medium",
      sideEffects: "write",
      headlessAllowed: true,
      // CONTRACT: mkdir is non-destructive and idempotent, so a scheduled
      // agent may still lay out a directory. The tools that put content on
      // disk (write_file, download_file) carry the headless denials.
    },
  ],
  [
    "run_ssh_command",
    { riskLevel: "high", sideEffects: "write", headlessAllowed: false },
  ],
  [
    "run_local_command",
    { riskLevel: "high", sideEffects: "write", headlessAllowed: false },
  ],
  [
    "read_local_command_output",
    { riskLevel: "low", sideEffects: "read", readOnlyHint: true, headlessAllowed: true },
  ],
  [
    "stop_local_command",
    { riskLevel: "medium", sideEffects: "write", headlessAllowed: true },
  ],
  [
    "ssh_put_file",
    { riskLevel: "high", sideEffects: "write", headlessAllowed: false },
  ],
  [
    "ssh_get_file",
    { riskLevel: "medium", sideEffects: "write", headlessAllowed: true },
  ],
  [
    "run_skill_script_on_ssh",
    {
      riskLevel: "medium",
      sideEffects: "write",
      headlessAllowed: true,
      // CONTRACT: base risk is medium + headlessAllowed=true because the script
      // bytes are reviewed skill content (not LLM-authored); dangerous LLM-supplied
      // `args` dynamically escalate to critical + requiresApproval below.
    },
  ],
]);

const DANGEROUS_SSH_PATTERNS = [
  /(?<![\w-])rm\b/i,
  /(?<![\w-])rmi\b/i,
  /\bdelete\b/i, // Unbounded on the left to catch flags like `rsync --delete`
  /(?<![\w-])drop\b/i,
  /\bmv\b/i,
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

const WRITE_SQL_PATTERNS = [
  /\binsert\b/i,
  /\bupdate\b/i,
  /\bdelete\b/i,
  /\bdrop\b/i,
  /\balter\b/i,
  /\bcreate\b/i,
  /\btruncate\b/i,
  /\breplace\b/i,
];

/** Risk level ordering for comparison (higher value = higher risk) */
const RISK_ORDER: Record<RiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

/**
 * Evaluate the effective risk and approval requirement for a tool call.
 * Combines static metadata, MCP standard annotations, global MCP fallback policy,
 * and parameter-level dynamic escalation (SSH/SQL).
 */
export function evaluateToolRisk(
  toolName: string,
  args?: unknown,
  meta?: ToolRiskMeta,
  mcpDefaultPolicy: McpDefaultPolicy = "lenient",
): ToolRiskEvaluation {
  const isMcp = meta?.source === "mcp" || Boolean(meta?.mcpServerId);
  // 1. Built-in tool lookup (never match MCP tools against built-in names)
  const builtinMeta = isMcp ? undefined : BUILTIN_TOOL_RISK_MAP.get(toolName);
  const effectiveMeta: ToolRiskMeta = {
    ...builtinMeta,
    ...meta,
  };

  let riskLevel: RiskLevel = effectiveMeta.riskLevel ?? "medium";
  let sideEffects: SideEffects = effectiveMeta.sideEffects ?? "write";
  let headlessAllowed = effectiveMeta.headlessAllowed ?? true;
  let reason: string | undefined;

  // 2. Resolve MCP standard annotations if present
  if (effectiveMeta.destructiveHint === true) {
    riskLevel = "critical";
    sideEffects = "destructive";
    headlessAllowed = false;
    reason = "MCP destructiveHint is true";
  } else if (effectiveMeta.readOnlyHint === true) {
    riskLevel = "low";
    sideEffects = effectiveMeta.sideEffects ?? "read";
    headlessAllowed = true;
    reason = "MCP readOnlyHint is true";
  } else if (!builtinMeta && !meta?.riskLevel) {
    // Unannotated tool (e.g. unknown third-party MCP tool)
    if (mcpDefaultPolicy === "lenient") {
      riskLevel = "medium";
      sideEffects = "write";
      headlessAllowed = true;
      reason = "unannotated tool under lenient policy";
    } else {
      riskLevel = "high";
      sideEffects = "write";
      headlessAllowed = false;
      reason = `unannotated tool under ${mcpDefaultPolicy} policy (fail-closed)`;
    }
  }

  // 3. Dynamic parameter analysis (assessArgs) for built-in SSH/local-shell/SQL/slides tools
  if (!isMcp && toolName === "run_ssh_command" && args && typeof args === "object") {
    const cmd = (args as { command?: unknown }).command;
    if (typeof cmd === "string" && DANGEROUS_SSH_PATTERNS.some((p) => p.test(cmd))) {
      riskLevel = "critical";
      sideEffects = "destructive";
      headlessAllowed = false;
      reason = "SSH command contains dangerous operation";
    }
  } else if (!isMcp && toolName === "run_local_command" && args && typeof args === "object") {
    const cmd = (args as { command?: unknown }).command;
    if (typeof cmd === "string" && DANGEROUS_LOCAL_SHELL_PATTERNS.some((p) => p.test(cmd))) {
      riskLevel = "critical";
      sideEffects = "destructive";
      headlessAllowed = false;
      reason = "Local shell command contains dangerous operation";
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
      headlessAllowed = false;
      reason = "SSH skill script argument contains dangerous operation";
    }
  } else if (!isMcp && toolName === "extract_dataset_by_sql" && args && typeof args === "object") {
    const sql = (args as { sql_text?: unknown }).sql_text;
    if (typeof sql === "string" && WRITE_SQL_PATTERNS.some((p) => p.test(sql))) {
      riskLevel = "high";
      sideEffects = "write";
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
      reason = "Deleting slides from presentation";
    }
  }

  // 4. Apply DB tool risk overrides if present
  // SECURITY: Override cannot lower dynamically-escalated risk from parameter analysis
  const source = isMcp ? "mcp" : builtinMeta ? "builtin" : "mcp";
  const overrideToolName = isMcp && meta?.rawToolName ? meta.rawToolName : toolName;
  const override = getToolRiskOverride(source, meta?.mcpServerId, overrideToolName);
  if (override && override.enabled) {
    if (override.riskLevel) {
      // Only allow override if it does not lower the current risk level
      const overrideLevel = override.riskLevel as RiskLevel;
      if (RISK_ORDER[overrideLevel] >= RISK_ORDER[riskLevel]) {
        riskLevel = overrideLevel;
      }
      // If override tries to lower risk, ignore the riskLevel change but keep other overrides
    }
    if (typeof override.headlessAllowed === "boolean") {
      headlessAllowed = override.headlessAllowed;
    }
    reason = "admin database override applied";
  }

  // Approval required when risk is high/critical, or overridden by admin
  let requiresApproval = riskLevel === "high" || riskLevel === "critical";
  if (override && override.enabled) {
    if (override.requireApproval === "always") {
      requiresApproval = true;
    } else if (override.requireApproval === "never") {
      requiresApproval = false;
    }
  }

  return {
    riskLevel,
    sideEffects,
    requiresApproval,
    headlessAllowed,
    reason,
  };
}
