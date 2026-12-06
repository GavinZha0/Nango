/**
 * App-layer DataSource policy enforcement. See docs/data-sources.md.
 */

import { Parser, type AST } from "node-sql-parser";

import type { DataSourceId, DataSourcePolicy } from "./types";

const parser = new Parser();

/** Map our provider id to node-sql-parser's dialect string. Vertica
 *  speaks Postgres-compatible SQL so it parses under PostgreSQL. */
function dialectFor(provider: DataSourceId): string {
  switch (provider) {
    case "postgres":
      return "PostgreSQL";
    case "mysql":
      return "MySQL";
    case "mariadb":
      return "MariaDB";
    case "vertica":
      return "PostgreSQL";
  }
}

export type PolicyViolationCode =
  | "PARSE_ERROR"
  | "WRITE_NOT_ALLOWED"
  | "TABLE_NOT_ALLOWED"
  | "TABLE_DENIED"
  | "MULTIPLE_STATEMENTS";

export interface PolicyOk {
  ok: true;
  /** True when the parsed SQL contains any non-SELECT (write/DDL) operation. */
  isWrite: boolean;
}
export interface PolicyFail {
  ok: false;
  code: PolicyViolationCode;
  message: string;
}
export type PolicyResult = PolicyOk | PolicyFail;

export function validateSqlAgainstPolicy(
  sql: string,
  provider: DataSourceId,
  policy: DataSourcePolicy,
  opts: { singleStatement?: boolean } = {},
): PolicyResult {
  const dialect = dialectFor(provider);

  let astResult: AST[] | AST;
  let entries: string[];
  try {
    astResult = parser.astify(sql, { database: dialect });
    entries = parser.tableList(sql, { database: dialect });
  } catch (err) {
    // Fail closed: if we can't parse, we can't reason about safety.
    return {
      ok: false,
      code: "PARSE_ERROR",
      message:
        `[Syntax Error]: Failed to parse SQL query (${err instanceof Error ? err.message : String(err)})`,
    };
  }

  const statements = Array.isArray(astResult) ? astResult : [astResult];
  if (opts.singleStatement && statements.length > 1) {
    return {
      ok: false,
      code: "MULTIPLE_STATEMENTS",
      message:
        "Only a single SQL statement is supported; split the script into separate queries.",
    };
  }

  const cteNames = collectCteNames(astResult);
  const allowSet = policy.tableAllowlist
    ? new Set(policy.tableAllowlist)
    : null;
  const denySet = new Set(policy.tableDenylist);
  let hasWrite = statements.some((stmt) => stmt.type !== "select");

  for (const entry of entries) {
    // Format: "<type>::<db>::<table>", e.g. "select::null::users".
    const [type, , table] = entry.split("::");
    if (!table) continue;

    // CTE names appear as fake table refs; skip — the inner SELECT
    // body's actual tables are listed separately.
    if (cteNames.has(table)) continue;

    if (type !== "select") {
      hasWrite = true;
    }

    if (policy.readOnly && type !== "select") {
      return {
        ok: false,
        code: "WRITE_NOT_ALLOWED",
        message:
          `[Security Check Failed]: Data source is read-only; ${type.toUpperCase()} on ` +
          `"${table}" is not permitted.`,
      };
    }
    if (denySet.has(table)) {
      return {
        ok: false,
        code: "TABLE_DENIED",
        message:
          `[Security Check Failed]: Table "${table}" is on the data source's deny list and ` +
          `cannot be queried.`,
      };
    }
    if (allowSet && !allowSet.has(table)) {
      return {
        ok: false,
        code: "TABLE_NOT_ALLOWED",
        message:
          `[Security Check Failed]: Table "${table}" is not in the data source's allow list.`,
      };
    }
  }

  if (policy.readOnly && hasWrite) {
    return {
      ok: false,
      code: "WRITE_NOT_ALLOWED",
      message:
        "[Security Check Failed]: Data source is read-only; write or DDL statements are not permitted.",
    };
  }

  return { ok: true, isWrite: hasWrite };
}

const LEADING_WRITE_SQL_RE =
  /^\s*(?:insert|update|delete|drop|alter|create|truncate|replace|merge|grant|revoke)\b/i;

/**
 * Determine via SQL AST whether a query contains any write/DDL operation.
 * Avoids false positives on read-only queries like `SELECT REPLACE(...)` or
 * string literals containing write keywords.
 */
export function isWriteSqlStatement(
  sql: string,
  provider: DataSourceId = "postgres",
): boolean {
  const cleaned = sql.trim().replace(/;\s*$/, "");
  if (!cleaned) return false;
  const dialect = dialectFor(provider);
  try {
    const astResult = parser.astify(cleaned, { database: dialect });
    const statements = Array.isArray(astResult) ? astResult : [astResult];
    if (statements.some((stmt) => stmt.type !== "select")) return true;
    const cteNames = collectCteNames(astResult);
    const entries = parser.tableList(cleaned, { database: dialect });
    return entries.some((entry) => {
      const [type, , table] = entry.split("::");
      return Boolean(table) && !cteNames.has(table) && type !== "select";
    });
  } catch {
    return LEADING_WRITE_SQL_RE.test(cleaned);
  }
}

// Internals

/**
 * Walk the AST's WITH clauses and collect declared CTE names so they
 * can be subtracted from the `tableList()` output (which would
 * otherwise treat them as real tables).
 */
function collectCteNames(ast: AST[] | AST): Set<string> {
  const out = new Set<string>();
  const stmts = Array.isArray(ast) ? ast : [ast];
  for (const stmt of stmts) {
    const withs = (stmt as { with?: unknown }).with;
    if (!Array.isArray(withs)) continue;
    for (const w of withs) {
      const name = (w as { name?: { value?: string } }).name?.value;
      if (typeof name === "string") out.add(name);
    }
  }
  return out;
}
