// Thin streaming database drivers (PostgreSQL, MySQL/MariaDB, SQLite) with native pushdown.
import { DatabaseSync } from "node:sqlite";
import {
  NangoError,
  type DataSourceConfig,
  type DataSourceTestResultDto,
  type DatabaseProvider,
} from "@nango/shared";
import mysql from "mysql2/promise";
import mysqlStream from "mysql2";
import pg from "pg";
import Cursor from "pg-cursor";

export interface DataSourceAuthMaterial {
  username: string;
  password: string;
}

export interface ColumnSchema {
  name: string;
  type: string;
  nullable?: boolean;
}

export interface TableSchemaInfo {
  name: string;
  columns?: ColumnSchema[];
}

export interface RowBatch {
  columns: ColumnSchema[];
  rows: Record<string, unknown>[];
}

export interface StreamQueryOptions {
  maxRows: number;
  batchSize?: number;
  timeoutMs: number;
  params?: unknown[];
  signal?: AbortSignal;
}

export interface CompiledSql {
  sql: string;
  values: unknown[];
}

// Compile named :param placeholders (including array expansion for IN (:ids)) into driver-native bindings.
export function compileNamedSql(
  sql: string,
  params: Record<string, unknown> | undefined,
  provider: DatabaseProvider,
): CompiledSql {
  if (!params || Object.keys(params).length === 0) {
    return { sql, values: [] };
  }
  const values: unknown[] = [];
  let out = "";
  let i = 0;
  const len = sql.length;

  const pushValue = (val: unknown): string => {
    values.push(val);
    return provider === "postgres" ? `$${values.length}` : "?";
  };

  while (i < len) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Single- or double-quoted literal/identifier
    if (ch === "'" || ch === '"') {
      out += ch;
      i++;
      while (i < len) {
        const c = sql[i]!;
        out += c;
        i++;
        if (c === ch) {
          if (sql[i] === ch) {
            out += sql[i]!;
            i++;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Line comment --
    if (ch === "-" && next === "-") {
      while (i < len && sql[i] !== "\n") {
        out += sql[i]!;
        i++;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      out += "/*";
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) {
        out += sql[i]!;
        i++;
      }
      if (i < len) {
        out += "*/";
        i += 2;
      }
      continue;
    }

    // Postgres cast operator ::
    if (ch === ":" && next === ":") {
      out += "::";
      i += 2;
      continue;
    }

    // Named parameter :name
    if (ch === ":" && next && /[A-Za-z_]/.test(next)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_]/.test(sql[j]!)) j++;
      const name = sql.slice(i + 1, j);
      if (!(name in params)) {
        throw new NangoError("INVALID_STATE", `Missing SQL parameter ':${name}'.`);
      }
      const val = params[name];
      if (Array.isArray(val)) {
        if (val.length === 0) {
          throw new NangoError(
            "INVALID_STATE",
            `SQL parameter ':${name}' cannot be an empty array (check length before querying).`,
          );
        }
        out += val.map((item) => pushValue(item)).join(", ");
      } else {
        out += pushValue(val ?? null);
      }
      i = j;
      continue;
    }

    out += ch;
    i++;
  }

  return { sql: out, values };
}

export type DataSourceTestResult = DataSourceTestResultDto;

export interface IDataSourceDriver {
  readonly provider: DatabaseProvider;
  testConnection(
    source: DataSourceConfig,
    auth: DataSourceAuthMaterial | null,
  ): Promise<DataSourceTestResult>;
  describeSchema(
    source: DataSourceConfig,
    auth: DataSourceAuthMaterial | null,
    tableName?: string,
  ): Promise<{ tables: TableSchemaInfo[] }>;
  streamQuery(
    source: DataSourceConfig,
    auth: DataSourceAuthMaterial | null,
    sql: string,
    opts: StreamQueryOptions,
  ): AsyncIterable<RowBatch>;
}

function isTableVisible(tableName: string, source: DataSourceConfig): boolean {
  const lower = tableName.toLowerCase();
  if (source.tableDenylist.some((t) => t.toLowerCase() === lower)) return false;
  if (source.tableAllowlist.length > 0) {
    return source.tableAllowlist.some((t) => t.toLowerCase() === lower);
  }
  return true;
}

function requireAuth(
  source: DataSourceConfig,
  auth: DataSourceAuthMaterial | null,
): DataSourceAuthMaterial {
  if (!auth) {
    throw new NangoError(
      "NOT_FOUND",
      `Credential '${source.credentialRef ?? ""}' not found or invalid for data source '${source.id}'.`,
    );
  }
  return auth;
}

// 1. PostgreSQL Driver (pg + pg-cursor)
const postgresDriver: IDataSourceDriver = {
  provider: "postgres",

  async testConnection(source, auth) {
    const started = Date.now();
    const creds = requireAuth(source, auth);
    const client = new pg.Client({
      host: source.host || "127.0.0.1",
      port: source.port ?? 5432,
      database: source.database,
      user: creds.username,
      password: creds.password,
      ssl: source.ssl ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: 10_000,
    });
    try {
      await client.connect();
      const res = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')`,
      );
      return {
        ok: true,
        latencyMs: Date.now() - started,
        tableCount: Number(res.rows[0]?.cnt ?? 0),
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      await client.end().catch(() => {});
    }
  },

  async describeSchema(source, auth, tableName) {
    const creds = requireAuth(source, auth);
    const client = new pg.Client({
      host: source.host || "127.0.0.1",
      port: source.port ?? 5432,
      database: source.database,
      user: creds.username,
      password: creds.password,
      ssl: source.ssl ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: 10_000,
    });
    try {
      await client.connect();
      const tblRes = await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type IN ('BASE TABLE', 'VIEW')
         ORDER BY table_name`,
      );
      const visible = tblRes.rows.map((r) => r.table_name).filter((t) => isTableVisible(t, source));
      if (!tableName) {
        return { tables: visible.map((name) => ({ name })) };
      }
      if (!visible.some((t) => t.toLowerCase() === tableName.toLowerCase())) {
        throw new NangoError("NOT_FOUND", `Table '${tableName}' not found or restricted.`);
      }
      const colRes = await client.query<{
        column_name: string;
        data_type: string;
        is_nullable: string;
      }>(
        `SELECT column_name, data_type, is_nullable FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
        [tableName],
      );
      return {
        tables: [
          {
            name: tableName,
            columns: colRes.rows.map((c) => ({
              name: c.column_name,
              type: c.data_type,
              nullable: c.is_nullable === "YES",
            })),
          },
        ],
      };
    } finally {
      await client.end().catch(() => {});
    }
  },

  async *streamQuery(source, auth, sql, opts) {
    const creds = requireAuth(source, auth);
    const batchSize = opts.batchSize ?? 10_000;
    const client = new pg.Client({
      host: source.host || "127.0.0.1",
      port: source.port ?? 5432,
      database: source.database,
      user: creds.username,
      password: creds.password,
      ssl: source.ssl ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: 10_000,
      statement_timeout: opts.timeoutMs,
    });
    await client.connect();
    let cursor: Cursor | null = null;
    try {
      if (source.readOnly) {
        await client.query("BEGIN TRANSACTION READ ONLY");
      }
      cursor = client.query(new Cursor(sql, opts.params));
      let total = 0;
      let columns: ColumnSchema[] = [];

      while (total < opts.maxRows) {
        if (opts.signal?.aborted) {
          throw new NangoError("ABORTED", "SQL query aborted.");
        }
        const toRead = Math.min(batchSize, opts.maxRows - total);
        const rows = await cursor.read(toRead);
        if (rows.length === 0) break;
        if (columns.length === 0 && rows[0]) {
          columns = Object.keys(rows[0]).map((name) => ({ name, type: "unknown" }));
        }
        total += rows.length;
        yield { columns, rows: rows as Record<string, unknown>[] };
        if (rows.length < toRead) break;
      }
      if (source.readOnly) {
        await client.query("COMMIT").catch(() => {});
      }
    } finally {
      if (cursor) {
        await new Promise<void>((res) => cursor!.close(() => res()));
      }
      await client.end().catch(() => {});
    }
  },
};

// 2. MySQL / MariaDB Driver (mysql2)
function createMysqlDriver(provider: "mysql" | "mariadb"): IDataSourceDriver {
  return {
    provider,

    async testConnection(source, auth) {
      const started = Date.now();
      const creds = requireAuth(source, auth);
      let conn: mysql.Connection | null = null;
      try {
        conn = await mysql.createConnection({
          host: source.host || "127.0.0.1",
          port: source.port ?? 3306,
          database: source.database,
          user: creds.username,
          password: creds.password,
          ssl: source.ssl ? { rejectUnauthorized: false } : undefined,
          connectTimeout: 10_000,
        });
        const [rows] = await conn.query<mysql.RowDataPacket[]>(
          `SELECT COUNT(*) AS cnt FROM information_schema.tables WHERE table_schema = ?`,
          [source.database],
        );
        return {
          ok: true,
          latencyMs: Date.now() - started,
          tableCount: Number(rows[0]?.cnt ?? 0),
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        await conn?.end().catch(() => {});
      }
    },

    async describeSchema(source, auth, tableName) {
      const creds = requireAuth(source, auth);
      const conn = await mysql.createConnection({
        host: source.host || "127.0.0.1",
        port: source.port ?? 3306,
        database: source.database,
        user: creds.username,
        password: creds.password,
        ssl: source.ssl ? { rejectUnauthorized: false } : undefined,
        connectTimeout: 10_000,
      });
      try {
        const [tblRows] = await conn.query<mysql.RowDataPacket[]>(
          `SELECT TABLE_NAME AS name FROM information_schema.tables
           WHERE table_schema = ? ORDER BY TABLE_NAME`,
          [source.database],
        );
        const visible = tblRows.map((r) => String(r.name)).filter((t) => isTableVisible(t, source));
        if (!tableName) {
          return { tables: visible.map((name) => ({ name })) };
        }
        if (!visible.some((t) => t.toLowerCase() === tableName.toLowerCase())) {
          throw new NangoError("NOT_FOUND", `Table '${tableName}' not found or restricted.`);
        }
        const [colRows] = await conn.query<mysql.RowDataPacket[]>(
          `SELECT COLUMN_NAME AS name, DATA_TYPE AS type, IS_NULLABLE AS nullable
           FROM information_schema.columns
           WHERE table_schema = ? AND table_name = ? ORDER BY ORDINAL_POSITION`,
          [source.database, tableName],
        );
        return {
          tables: [
            {
              name: tableName,
              columns: colRows.map((c) => ({
                name: String(c.name),
                type: String(c.type),
                nullable: c.nullable === "YES",
              })),
            },
          ],
        };
      } finally {
        await conn.end().catch(() => {});
      }
    },

    async *streamQuery(source, auth, sql, opts) {
      const creds = requireAuth(source, auth);
      const batchSize = opts.batchSize ?? 10_000;
      const conn = mysqlStream.createConnection({
        host: source.host || "127.0.0.1",
        port: source.port ?? 3306,
        database: source.database,
        user: creds.username,
        password: creds.password,
        ssl: source.ssl ? { rejectUnauthorized: false } : undefined,
        connectTimeout: 10_000,
      });

      try {
        if (source.readOnly) {
          conn.query("START TRANSACTION READ ONLY");
        }
        const stream = conn
          .query({ sql, values: opts.params, timeout: opts.timeoutMs })
          .stream({ highWaterMark: 1000 });
        let batch: Record<string, unknown>[] = [];
        let columns: ColumnSchema[] = [];
        let total = 0;

        for await (const rawRow of stream) {
          if (opts.signal?.aborted) {
            stream.destroy();
            throw new NangoError("ABORTED", "SQL query aborted.");
          }
          const row = rawRow as Record<string, unknown>;
          if (columns.length === 0) {
            columns = Object.keys(row).map((name) => ({ name, type: "unknown" }));
          }
          batch.push(row);
          total++;
          if (batch.length >= batchSize || total >= opts.maxRows) {
            yield { columns, rows: batch };
            batch = [];
          }
          if (total >= opts.maxRows) {
            stream.destroy();
            break;
          }
        }
        if (batch.length > 0) {
          yield { columns, rows: batch };
        }
      } finally {
        conn.destroy();
      }
    },
  };
}

// 3. SQLite Driver (Node 26 built-in node:sqlite, zero third-party deps)
const sqliteDriver: IDataSourceDriver = {
  provider: "sqlite",

  async testConnection(source) {
    const started = Date.now();
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(source.database, { readOnly: source.readOnly });
      const row = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'`,
        )
        .get() as { cnt: number };
      return {
        ok: true,
        latencyMs: Date.now() - started,
        tableCount: Number(row?.cnt ?? 0),
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      db?.close();
    }
  },

  async describeSchema(source, _auth, tableName) {
    const db = new DatabaseSync(source.database, { readOnly: true });
    try {
      const tblRows = db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name`,
        )
        .all() as Array<{ name: string }>;
      const visible = tblRows.map((r) => r.name).filter((t) => isTableVisible(t, source));
      if (!tableName) {
        return { tables: visible.map((name) => ({ name })) };
      }
      const exact = visible.find((t) => t.toLowerCase() === tableName.toLowerCase());
      if (!exact) {
        throw new NangoError("NOT_FOUND", `Table '${tableName}' not found or restricted.`);
      }
      const escaped = exact.replace(/"/g, '""');
      const cols = db.prepare(`PRAGMA table_info("${escaped}")`).all() as Array<{
        name: string;
        type: string;
        notnull: number;
      }>;
      return {
        tables: [
          {
            name: exact,
            columns: cols.map((c) => ({
              name: c.name,
              type: c.type || "TEXT",
              nullable: c.notnull === 0,
            })),
          },
        ],
      };
    } finally {
      db.close();
    }
  },

  async *streamQuery(source, _auth, sql, opts) {
    const batchSize = opts.batchSize ?? 10_000;
    const db = new DatabaseSync(source.database, { readOnly: source.readOnly });
    try {
      const stmt = db.prepare(sql);
      const sqliteParams = (opts.params ?? []).map((v) => {
        if (v === null || v === undefined) return null;
        if (typeof v === "boolean") return v ? 1 : 0;
        if (typeof v === "string" || typeof v === "number" || typeof v === "bigint") return v;
        if (v instanceof Uint8Array) return v;
        if (v instanceof Date) return v.toISOString();
        return JSON.stringify(v);
      });
      let batch: Record<string, unknown>[] = [];
      let columns: ColumnSchema[] = [];
      let total = 0;

      for (const rawRow of stmt.iterate(...sqliteParams)) {
        if (opts.signal?.aborted) {
          throw new NangoError("ABORTED", "SQL query aborted.");
        }
        const row = rawRow as Record<string, unknown>;
        if (columns.length === 0) {
          columns = Object.keys(row).map((name) => ({ name, type: "unknown" }));
        }
        batch.push(row);
        total++;
        if (batch.length >= batchSize || total >= opts.maxRows) {
          yield { columns, rows: batch };
          batch = [];
        }
        if (total >= opts.maxRows) break;
      }
      if (batch.length > 0) {
        yield { columns, rows: batch };
      }
    } finally {
      db.close();
    }
  },
};

const DRIVERS: Record<DatabaseProvider, IDataSourceDriver> = {
  postgres: postgresDriver,
  mysql: createMysqlDriver("mysql"),
  mariadb: createMysqlDriver("mariadb"),
  sqlite: sqliteDriver,
};

export function getDataSourceDriver(provider: DatabaseProvider): IDataSourceDriver {
  return DRIVERS[provider];
}
