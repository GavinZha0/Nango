/**
 * Static Security Scan — Lightweight AST & pattern inspection before code execution.
 *
 * Implements Nango Node 9 G21 static safety scan for python and javascript code text
 * prior to dispatching into sandbox containers or subprocesses.
 *
 * See docs/architecture-improvements.md (G21 Skill-script & code scan).
 */

import "server-only";

import { scanCodeAst } from "./code-ast-scan";

export interface StaticScanViolation {
  ruleId: string;
  message: string;
  severity: "error" | "warning";
}

export interface StaticScanResult {
  passed: boolean;
  violations: StaticScanViolation[];
}

/** Default forbidden call & import patterns for Python */
const PYTHON_FORBIDDEN_PATTERNS: Array<{ id: string; pattern: RegExp; message: string }> = [
  {
    id: "BANNED_SUBPROCESS",
    pattern: /\b(subprocess|os\.system|os\.popen|os\.spawn|os\.exec|pty\.spawn)\b/,
    message: "Use of subprocess or shell command execution is prohibited.",
  },
  {
    id: "BANNED_DYNAMIC_EVAL",
    pattern: /\b(eval\s*\(|exec\s*\(|compile\s*\(|__import__\s*\()\b/,
    message: "Dynamic code execution (eval/exec/__import__) is prohibited.",
  },
  {
    id: "BANNED_RAW_SOCKET",
    pattern: /\b(socket\.socket|urllib\.request|requests\.(get|post|put|delete)|aiohttp)\b/,
    message: "Raw network socket or outbound HTTP requests in sandbox code are prohibited.",
  },
  {
    id: "BANNED_DUNDER_REFLECT",
    pattern: /__subclasses__|__globals__|__code__|__builtins__/,
    message: "Reflection/dunder attribute access for sandbox escape is prohibited.",
  },
  {
    id: "BANNED_JS_BRIDGE",
    pattern: /(?:^|[\s;])(?:import\s+(?:js|pyodide_js|_pyodide_core)\b|from\s+(?:js|pyodide_js|_pyodide_core)\b)/m,
    message: "Accessing the Pyodide JavaScript bridge (js / pyodide_js) is prohibited.",
  },
];

/** Default forbidden patterns for JavaScript */
const JS_FORBIDDEN_PATTERNS: Array<{ id: string; pattern: RegExp; message: string }> = [
  {
    id: "BANNED_CHILD_PROCESS",
    pattern: /\b(child_process|spawn|execFile|fork)\b/,
    message: "Use of child_process in sandbox scripts is prohibited.",
  },
  {
    id: "BANNED_DYNAMIC_EVAL",
    pattern: /\b(eval\s*\(|Function\s*\()\b/,
    message: "Dynamic JS code execution (eval/Function) is prohibited.",
  },
];

const STATIC_SCAN_CACHE_MAX = 32;
const staticScanCache = new Map<string, StaticScanResult>();

/**
 * Perform a fast pre-execution static scan on code text.
 *
 * Security guardrails are evaluated first. If safety rules pass,
 * WASM AST inspection is invoked for syntax and undeclared symbol checks.
 * Results are memoized in a small bounded cache so pre-HITL precheck and
 * in-tool defense-in-depth never parse the same AST twice.
 */
export async function scanCodeStatic(
  codeText: string,
  language: "python" | "javascript" = "python",
): Promise<StaticScanResult> {
  const cacheKey = `${language}\0${codeText}`;
  const cached = staticScanCache.get(cacheKey);
  if (cached) return cached;

  const violations: StaticScanViolation[] = [];
  const patterns = language === "python" ? PYTHON_FORBIDDEN_PATTERNS : JS_FORBIDDEN_PATTERNS;

  // Step 1: Security guardrail check (priority)
  for (const item of patterns) {
    if (item.pattern.test(codeText)) {
      violations.push({
        ruleId: item.id,
        message: item.message,
        severity: "error",
      });
    }
  }

  // If security violations are found, abort early (do not run AST check)
  if (violations.length > 0) {
    const result: StaticScanResult = { passed: false, violations };
    cacheStaticScanResult(cacheKey, result);
    return result;
  }

  // Step 2: WASM AST static syntax & undefined symbol check
  const astViolations = await scanCodeAst(codeText, language);
  violations.push(...astViolations);

  const result: StaticScanResult = {
    passed: violations.length === 0,
    violations,
  };
  if (!violations.some((v) => v.ruleId === "AST_PARSER_ERROR")) {
    cacheStaticScanResult(cacheKey, result);
  }
  return result;
}

function cacheStaticScanResult(key: string, result: StaticScanResult): void {
  if (staticScanCache.size >= STATIC_SCAN_CACHE_MAX) {
    const oldest = staticScanCache.keys().next().value;
    if (oldest !== undefined) staticScanCache.delete(oldest);
  }
  staticScanCache.set(key, result);
}

