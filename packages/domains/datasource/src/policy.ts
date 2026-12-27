// SQL AST policy guardrail: single-statement, read-only enforcement, and table allow/deny lists.
import type { DatabaseProvider } from "@nango/shared";
// QUIRK: node-sql-parser is CJS; default-import for native Node 26 ESM compatibility.
import nodeSqlParser, { type AST } from "node-sql-parser";

const { Parser } = nodeSqlParser;
const parser = new Parser();

function dialectFor(provider: DatabaseProvider): string {
  switch (provider) {
    case "postgres":
      return "PostgreSQL";
    case "mysql":
      return "MySQL";
    case "mariadb":
      return "MariaDB";
    case "sqlite":
      return "SQLite";
  }
}

function collectCteNames(node: unknown, out = new Set<string>()): Set<string> {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) collectCteNames(item, out);
    return out;
  }
  const rec = node as Record<string, unknown>;
  if (Array.isArray(rec.with)) {
    for (const cte of rec.with) {
      if (cte && typeof cte === "object") {
        const nameObj = (cte as { name?: { value?: string } | string }).name;
        const name = typeof nameObj === "string" ? nameObj : nameObj?.value;
        if (name) out.add(name.toLowerCase());
      }
    }
  }
  for (const val of Object.values(rec)) {
    if (val && typeof val === "object") collectCteNames(val, out);
  }
  return out;
}

export interface SqlPolicyConfig {
  readOnly: boolean;
  tableAllowlist?: readonly string[];
  tableDenylist?: readonly string[];
}

export type SqlPolicyDecision =
  | { ok: true; isWrite: boolean; tables: string[] }
  | {
      ok: false;
      code:
        | "PARSE_ERROR"
        | "MULTIPLE_STATEMENTS"
        | "WRITE_NOT_ALLOWED"
        | "TABLE_DENIED"
        | "TABLE_NOT_ALLOWED";
      reason: string;
    };

export function validateSqlAgainstPolicy(
  sql: string,
  provider: DatabaseProvider,
  policy: SqlPolicyConfig,
  opts: { singleStatement?: boolean } = {},
): SqlPolicyDecision {
  const cleaned = sql.trim();
  if (!cleaned) {
    return { ok: false, code: "PARSE_ERROR", reason: "SQL query is empty." };
  }
  const dialect = dialectFor(provider);
  let astResult: AST | AST[];
  let entries: string[];
  try {
    astResult = parser.astify(cleaned, { database: dialect });
    entries = parser.tableList(cleaned, { database: dialect });
  } catch (err) {
    return {
      ok: false,
      code: "PARSE_ERROR",
      reason: `Failed to parse ${provider} SQL: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const statements = Array.isArray(astResult) ? astResult : [astResult];
  if (opts.singleStatement !== false && statements.length > 1) {
    return {
      ok: false,
      code: "MULTIPLE_STATEMENTS",
      reason: "Only a single SQL statement is allowed per query.",
    };
  }

  const cteNames = collectCteNames(astResult);
  const denySet = new Set((policy.tableDenylist ?? []).map((t) => t.toLowerCase()));
  const allowSet =
    policy.tableAllowlist && policy.tableAllowlist.length > 0
      ? new Set(policy.tableAllowlist.map((t) => t.toLowerCase()))
      : null;

  let isWrite = statements.some((stmt) => stmt.type !== "select");
  const referencedTables = new Set<string>();

  for (const entry of entries) {
    // node-sql-parser format: "<op>::<db>::<table>"
    const [op, db, rawTable] = entry.split("::");
    if (!rawTable) continue;
    const tableLower = rawTable.toLowerCase();
    const qualifiedLower = db && db !== "null" ? `${db.toLowerCase()}.${tableLower}` : tableLower;
    if (cteNames.has(tableLower)) continue;

    referencedTables.add(rawTable);
    if (op !== "select") isWrite = true;

    if (policy.readOnly && op !== "select") {
      return {
        ok: false,
        code: "WRITE_NOT_ALLOWED",
        reason: `Data source is read-only; ${op?.toUpperCase() ?? "WRITE"} on '${rawTable}' is forbidden.`,
      };
    }
    if (denySet.has(tableLower) || denySet.has(qualifiedLower)) {
      return {
        ok: false,
        code: "TABLE_DENIED",
        reason: `Table '${rawTable}' is on the data source's deny list.`,
      };
    }
    if (allowSet && !allowSet.has(tableLower) && !allowSet.has(qualifiedLower)) {
      return {
        ok: false,
        code: "TABLE_NOT_ALLOWED",
        reason: `Table '${rawTable}' is not in the data source's allow list.`,
      };
    }
  }

  if (policy.readOnly && isWrite) {
    return {
      ok: false,
      code: "WRITE_NOT_ALLOWED",
      reason: "Data source is read-only; write or DDL statements are forbidden.",
    };
  }

  return { ok: true, isWrite, tables: [...referencedTables] };
}
