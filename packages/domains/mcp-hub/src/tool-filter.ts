// Universal glob + dimension-grouped tool filter for stdio, Streamable HTTP, and OpenAPI MCP servers.
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

export interface ToolFilterCandidate {
  rawName: string;
  isWrite: boolean;
  path?: string;
  method?: string;
}

type RuleKind = "name" | "path" | "method" | "readonly";

interface ParsedRule {
  kind: RuleKind;
  pattern: string;
  negate: boolean;
}

function globMatch(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(value);
}

function parseRule(raw: string): ParsedRule | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const negate = trimmed.startsWith("!");
  const body = (negate ? trimmed.slice(1) : trimmed).trim();
  if (!body) return null;
  if (body.toLowerCase() === "read-only") return { kind: "readonly", pattern: body, negate };
  if (body.startsWith("/")) return { kind: "path", pattern: body, negate };
  if (HTTP_METHODS.has(body.toUpperCase())) {
    return { kind: "method", pattern: body.toUpperCase(), negate };
  }
  return { kind: "name", pattern: body, negate };
}

function matchesRule(rule: ParsedRule, c: ToolFilterCandidate): boolean {
  if (rule.kind === "readonly") return !c.isWrite;
  if (rule.kind === "method") return c.method?.toUpperCase() === rule.pattern;
  if (rule.kind === "path") {
    if (!c.path) return false;
    return rule.pattern.includes("*")
      ? globMatch(rule.pattern, c.path)
      : c.path.startsWith(rule.pattern);
  }
  return globMatch(rule.pattern, c.rawName);
}

// Positive rules OR within the same dimension and AND across dimensions; `!` rules always exclude.
export function matchesToolFilter(
  candidate: ToolFilterCandidate,
  filter?: readonly string[],
): boolean {
  if (!filter || filter.length === 0) return true;
  const parsed = filter.map(parseRule).filter((r): r is ParsedRule => r !== null);
  if (parsed.length === 0) return true;

  const positives = new Map<RuleKind, ParsedRule[]>();
  for (const rule of parsed) {
    if (rule.negate) {
      if (matchesRule(rule, candidate)) return false;
    } else {
      const list = positives.get(rule.kind) ?? [];
      list.push(rule);
      positives.set(rule.kind, list);
    }
  }

  for (const rules of positives.values()) {
    if (!rules.some((r) => matchesRule(r, candidate))) return false;
  }
  return true;
}
