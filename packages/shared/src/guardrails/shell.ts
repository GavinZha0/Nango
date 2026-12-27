// Shared shell command lexical analysis, categorized built-in read-only catalog, and policy evaluation.

export interface BuiltinReadOnlyCategory {
  readonly id: string;
  readonly label: string;
  readonly commands: readonly string[];
}

export const BUILTIN_READONLY_CATEGORIES: readonly BuiltinReadOnlyCategory[] = [
  {
    id: "system",
    label: "System & Process",
    commands: [
      "uptime",
      "uname",
      "hostname",
      "whoami",
      "id",
      "date",
      "w",
      "who",
      "df",
      "du",
      "free",
      "ps",
      "vmstat",
      "iostat",
      "lscpu",
      "lsblk",
      "lsof",
      "nproc",
    ],
  },
  {
    id: "files",
    label: "Files & Logs",
    commands: [
      "ls",
      "ll",
      "pwd",
      "stat",
      "file",
      "wc",
      "cat",
      "head",
      "tail",
      "grep",
      "egrep",
      "fgrep",
      "rg",
      "sort",
      "uniq",
      "cut",
      "tr",
      "which",
      "whereis",
      "realpath",
      "readlink",
      "basename",
      "dirname",
      "find",
    ],
  },
  {
    id: "network",
    label: "Network Diagnostics",
    commands: ["ip", "ifconfig", "ss", "netstat", "dig", "nslookup", "host", "traceroute", "ping"],
  },
  {
    id: "services",
    label: "Services & Containers",
    commands: ["systemctl", "journalctl", "service", "docker", "kubectl"],
  },
  {
    id: "git",
    label: "Git (Read-Only)",
    commands: ["git"],
  },
];

export const DEFAULT_SSH_COMMAND_DENY: readonly string[] = [
  "rm -rf /",
  "rm -rf /*",
  "mkfs*",
  "fdisk",
  "parted",
  "wipefs",
  "dd if=*",
  "shutdown",
  "reboot",
  "restart",
  "poweroff",
  "halt",
  "init 0",
  "init 6",
  "systemctl reboot",
  "systemctl poweroff",
  "systemctl halt",
  "docker volume rm*",
  "docker volume prune*",
  "docker system prune*",
  "podman volume rm*",
  "podman volume prune*",
  "podman system prune*",
];

const BUILTIN_CATASTROPHIC_RE: readonly RegExp[] = [
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/,
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(\/\s*$|\/\*)/,
  /\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+(\/\s*$|\/\*)/,
];

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Compile a user-friendly command rule (plain command, * wildcard, path prefix, or /regex/).
export function compileCommandRule(rawRule: string): RegExp {
  const rule = rawRule.trim();
  if (rule.length >= 2 && rule.startsWith("/") && rule.endsWith("/")) {
    return new RegExp(rule.slice(1, -1));
  }
  const body = rule
    .split(/\s+/)
    .map((part) => part.split("*").map(escapeRegexLiteral).join(".*"))
    .join("\\s+");
  // Path-like rule (e.g. /etc/shadow) matches anywhere in the command or segment.
  if (rule.startsWith("/")) {
    return new RegExp(body);
  }
  const hasTrailingWildcard = rule.endsWith("*");
  return new RegExp(`^(?:sudo\\s+)?${body}${hasTrailingWildcard ? "" : "(?:\\s|$)"}`);
}

const SHELL_INTERPRETERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "ash",
  "eval",
  "python",
  "python3",
  "perl",
  "ruby",
  "node",
]);

const SIMPLE_READONLY_CMDS = new Set([
  "uptime",
  "uname",
  "hostname",
  "whoami",
  "id",
  "date",
  "w",
  "who",
  "df",
  "du",
  "free",
  "ps",
  "vmstat",
  "iostat",
  "lscpu",
  "lsblk",
  "lsof",
  "nproc",
  "ls",
  "ll",
  "pwd",
  "stat",
  "file",
  "wc",
  "cat",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "sort",
  "uniq",
  "cut",
  "tr",
  "which",
  "whereis",
  "realpath",
  "readlink",
  "basename",
  "dirname",
  "ifconfig",
  "ss",
  "netstat",
  "dig",
  "nslookup",
  "host",
  "traceroute",
  "ping",
  "journalctl",
  "echo",
  "true",
  "false",
]);

const SUBCOMMAND_READONLY: Record<string, ReadonlySet<string>> = {
  ip: new Set(["addr", "address", "a", "route", "r", "link", "l", "neigh", "n"]),
  systemctl: new Set([
    "status",
    "is-active",
    "is-enabled",
    "is-failed",
    "list-units",
    "list-timers",
    "show",
  ]),
  docker: new Set(["ps", "images", "logs", "inspect", "info", "version", "stats"]),
  kubectl: new Set(["get", "describe", "logs", "top", "version", "cluster-info", "api-resources"]),
  git: new Set(["status", "log", "diff", "show", "branch", "tag", "rev-parse", "remote"]),
};

export interface ShellLexAnalysis {
  segments: string[];
  hasCommandSubstitution: boolean;
  hasProcessSubstitution: boolean;
  hasWriteRedirect: boolean;
  hasPipeToShell: boolean;
  unterminatedQuote: boolean;
}

function splitWords(segment: string): string[] {
  const words: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < segment.length) {
        cur += segment[++i]!;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      cur += segment[++i]!;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        words.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) words.push(cur);
  return words;
}

function isHarmlessRedirect(rest: string): boolean {
  const trimmed = rest.trimStart();
  // Allow 2>&1, >&2, >/dev/null, 2>/dev/null
  return /^&\d+/.test(trimmed) || /^\/dev\/null(\s|$|;|&|\|)/.test(trimmed);
}

// Quote-aware lexical splitter detecting command chaining, subshells, write redirects, and pipe-to-shell.
export function tokenizeShellCommand(command: string): ShellLexAnalysis {
  const segments: string[] = [];
  const pipeRightIndices = new Set<number>();
  let cur = "";
  let quote: "'" | '"' | null = null;
  let hasCommandSubstitution = false;
  let hasProcessSubstitution = false;
  let hasWriteRedirect = false;

  const pushSegment = (isPipe: boolean) => {
    const trimmed = cur.trim();
    if (trimmed) {
      segments.push(trimmed);
      if (isPipe) pipeRightIndices.add(segments.length);
    }
    cur = "";
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1] ?? "";

    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }

    if (quote === '"') {
      if (ch === "\\" && i + 1 < command.length) {
        cur += ch + next;
        i++;
        continue;
      }
      if (ch === "`" || (ch === "$" && next === "(")) {
        hasCommandSubstitution = true;
      }
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }

    // Outside quotes
    if (ch === "\\" && i + 1 < command.length) {
      cur += ch + next;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "`" || (ch === "$" && next === "(")) {
      hasCommandSubstitution = true;
      cur += ch;
      continue;
    }
    if ((ch === "<" || ch === ">") && next === "(") {
      hasProcessSubstitution = true;
      cur += ch;
      continue;
    }
    if (ch === ">") {
      const afterOp = next === ">" || next === "|" ? command.slice(i + 2) : command.slice(i + 1);
      if (!isHarmlessRedirect(afterOp)) {
        hasWriteRedirect = true;
      }
      cur += ch;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      pushSegment(false);
      continue;
    }
    if (ch === "&" && next === "&") {
      pushSegment(false);
      i++;
      continue;
    }
    if (ch === "|" && next === "|") {
      pushSegment(false);
      i++;
      continue;
    }
    if (ch === "|") {
      pushSegment(true);
      continue;
    }
    if (ch === "&" && command[i - 1] !== ">") {
      pushSegment(false);
      continue;
    }
    cur += ch;
  }
  pushSegment(false);

  let hasPipeToShell = false;
  for (const idx of pipeRightIndices) {
    const seg = segments[idx];
    if (!seg) continue;
    const words = splitWords(seg);
    let cmd = words[0] ?? "";
    if (cmd === "sudo" || cmd === "env") cmd = words[1] ?? "";
    const base = cmd.split("/").pop() ?? cmd;
    if (SHELL_INTERPRETERS.has(base)) {
      hasPipeToShell = true;
      break;
    }
  }

  return {
    segments,
    hasCommandSubstitution,
    hasProcessSubstitution,
    hasWriteRedirect,
    hasPipeToShell,
    unterminatedQuote: quote !== null,
  };
}

export function isSegmentBuiltinReadOnly(segment: string): boolean {
  const words = splitWords(segment);
  let idx = 0;
  // Skip leading inline env assignments (e.g. LANG=C ps aux)
  while (idx < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[idx]!)) {
    idx++;
  }
  const rawCmd = words[idx];
  if (!rawCmd) return false;
  const cmd = rawCmd.split("/").pop() ?? rawCmd;
  const args = words.slice(idx + 1);

  if (cmd === "find") {
    const dangerousFind = new Set([
      "-delete",
      "-exec",
      "-execdir",
      "-ok",
      "-okdir",
      "-fprint",
      "-fls",
    ]);
    return !args.some((a) => dangerousFind.has(a));
  }
  if (cmd === "service") {
    return args.length >= 2 && args[1] === "status";
  }
  if (cmd === "docker" && args[0] === "compose") {
    return args[1] === "ps" || args[1] === "logs" || args[1] === "config";
  }
  if (cmd === "git") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (!sub || !SUBCOMMAND_READONLY.git!.has(sub)) return false;
    // Block mutating git branch/tag flags (-d, -D, -m, -f) and git remote add/set-url/remove.
    if (sub === "branch" || sub === "tag") {
      return !args.some((a) => /^-[dDmMf]|^--(delete|move|force)/.test(a));
    }
    if (sub === "remote") {
      return args.every((a) => a === "remote" || a === "-v" || a === "--verbose");
    }
    return true;
  }
  const allowedSubs = SUBCOMMAND_READONLY[cmd];
  if (allowedSubs) {
    const sub = args.find((a) => !a.startsWith("-"));
    return Boolean(sub && allowedSubs.has(sub));
  }
  return SIMPLE_READONLY_CMDS.has(cmd);
}

export function isBuiltinReadOnlyCommand(command: string): boolean {
  const lex = tokenizeShellCommand(command);
  if (
    lex.unterminatedQuote ||
    lex.hasCommandSubstitution ||
    lex.hasProcessSubstitution ||
    lex.hasWriteRedirect ||
    lex.hasPipeToShell ||
    lex.segments.length === 0
  ) {
    return false;
  }
  return lex.segments.every(isSegmentBuiltinReadOnly);
}

export interface ShellPolicyDecision {
  allowed: boolean;
  readOnly: boolean;
  reason?: string;
  matchedPattern?: string;
}

export function evaluateShellCommandPolicy(
  command: string,
  opts: {
    commandAllow?: readonly string[] | null;
    commandDeny?: readonly string[];
  },
): ShellPolicyDecision {
  const lex = tokenizeShellCommand(command);
  if (lex.unterminatedQuote) {
    return { allowed: false, readOnly: false, reason: "Command contains an unterminated quote." };
  }
  if (lex.segments.length === 0) {
    return { allowed: false, readOnly: false, reason: "Command is empty." };
  }

  let denyRe: Array<{ raw: string; re: RegExp }>;
  let allowRe: RegExp[] | null;
  try {
    denyRe = (opts.commandDeny ?? []).map((p) => ({ raw: p, re: compileCommandRule(p) }));
    allowRe =
      opts.commandAllow && opts.commandAllow.length > 0
        ? opts.commandAllow.map((p) => compileCommandRule(p))
        : null;
  } catch (err) {
    return {
      allowed: false,
      readOnly: false,
      reason: `Invalid command policy rule: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  for (const re of BUILTIN_CATASTROPHIC_RE) {
    if (re.test(command) || lex.segments.some((seg) => re.test(seg))) {
      return {
        allowed: false,
        readOnly: false,
        reason: "Command rejected by built-in catastrophic command protection.",
      };
    }
  }

  // SECURITY: Deny rules always take precedence and check both full command and every chained segment.
  for (const { raw, re } of denyRe) {
    if (re.test(command) || lex.segments.some((seg) => re.test(seg))) {
      return {
        allowed: false,
        readOnly: false,
        reason: `Command rejected by denylist (rule: ${raw}).`,
        matchedPattern: raw,
      };
    }
  }

  if (lex.hasPipeToShell && /\b(curl|wget|base64)\b/.test(command)) {
    return {
      allowed: false,
      readOnly: false,
      reason: "Command rejected: piping downloaded or decoded content into a shell interpreter.",
    };
  }

  const isReadOnly =
    !lex.hasCommandSubstitution &&
    !lex.hasProcessSubstitution &&
    !lex.hasWriteRedirect &&
    !lex.hasPipeToShell &&
    lex.segments.every(isSegmentBuiltinReadOnly);

  if (allowRe !== null) {
    if (lex.hasCommandSubstitution || lex.hasProcessSubstitution) {
      return {
        allowed: false,
        readOnly: false,
        reason: "Command substitution is not permitted when a host allowlist is active.",
      };
    }
    for (const seg of lex.segments) {
      const segReadOnly =
        !lex.hasWriteRedirect && !lex.hasPipeToShell && isSegmentBuiltinReadOnly(seg);
      const matchedCustom = allowRe.some((re) => re.test(seg));
      if (!segReadOnly && !matchedCustom) {
        return {
          allowed: false,
          readOnly: false,
          reason: `Command segment '${seg.slice(0, 60)}' is not in built-in read-only or host allowlist.`,
        };
      }
    }
  }

  return { allowed: true, readOnly: isReadOnly };
}
