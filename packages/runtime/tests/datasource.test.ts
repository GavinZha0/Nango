import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DataSourceToolProvider,
  ParquetSlotCache,
  createDataSourceGuards,
  validateSqlAgainstPolicy,
} from "@nango/domain-datasource";
import { SecurityGateway } from "@nango/kernel";
import type { DataSourceConfig } from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  deleteDataSourceConfig,
  loadWorkspaceSnapshot,
  saveDataSourceConfig,
} from "../src/index.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SQL AST guardrails, SecurityGateway SQL guards, and SQLite -> DuckDB Parquet extraction", () => {
  it("enforces single-statement, readOnly, CTE awareness, and table deny/allow lists", () => {
    // Valid CTE query on allowed table
    const cteOk = validateSqlAgainstPolicy(
      "WITH recent AS (SELECT id, total FROM orders WHERE total > 10) SELECT * FROM recent",
      "postgres",
      { readOnly: true, tableAllowlist: ["orders"], tableDenylist: ["users_pii"] },
    );
    expect(cteOk.ok).toBe(true);
    if (cteOk.ok) expect(cteOk.isWrite).toBe(false);

    // Multi-statement injection rejected
    const multi = validateSqlAgainstPolicy("SELECT * FROM orders; DROP TABLE orders;", "postgres", {
      readOnly: true,
    });
    expect(multi.ok).toBe(false);
    if (!multi.ok) expect(multi.code).toBe("MULTIPLE_STATEMENTS");

    // Write blocked on read-only source
    const write = validateSqlAgainstPolicy("DELETE FROM orders WHERE id = 1", "mysql", {
      readOnly: true,
    });
    expect(write.ok).toBe(false);
    if (!write.ok) expect(write.code).toBe("WRITE_NOT_ALLOWED");

    // Denylist overrides allowlist
    const denied = validateSqlAgainstPolicy("SELECT * FROM users_pii", "sqlite", {
      readOnly: true,
      tableAllowlist: ["orders", "users_pii"],
      tableDenylist: ["users_pii"],
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe("TABLE_DENIED");
  });

  it("integrates sql-hard and sql-policy into SecurityGateway", () => {
    const roSource: DataSourceConfig = {
      id: "ro-db",
      name: "RO DB",
      enabled: true,
      kind: "database",
      provider: "postgres",
      database: "analytics",
      ssl: false,
      readOnly: true,
      tableAllowlist: [],
      tableDenylist: ["secrets"],
      maxRows: 10000,
      timeoutSec: 30,
    };
    const rwSource: DataSourceConfig = { ...roSource, id: "rw-db", name: "RW DB", readOnly: false };
    const sources = new Map([
      [roSource.id, roSource],
      [rwSource.id, rwSource],
    ]);

    const security = new SecurityGateway();
    security.setGrant({
      agentId: "analyst",
      allowWrites: false,
      approvalMode: "auto",
      dataSources: ["ro-db", "rw-db"],
    });
    security.setGrant({
      agentId: "auto-analyst",
      allowWrites: true,
      approvalMode: "never",
      dataSources: ["ro-db", "rw-db"],
    });
    for (const guard of createDataSourceGuards({
      getSources: () => sources,
      getAgentDataSources: (id) =>
        id === "analyst" || id === "auto-analyst" ? ["ro-db", "rw-db"] : [],
    })) {
      security.registerGuard(guard);
    }

    // SELECT auto-allows without approval
    expect(
      security.evaluateToolCall({
        toolName: "extract_dataset_by_sql",
        args: { dataSourceId: "ro-db", datasetName: "q1", sql: "SELECT * FROM orders" },
        agentId: "analyst",
        unattended: false,
        workingDir: null,
      }).action,
    ).toBe("allow");

    // Write on read-only DB is hard-denied even under 'never'
    expect(
      security.evaluateToolCall({
        toolName: "extract_dataset_by_sql",
        args: { dataSourceId: "ro-db", datasetName: "q1", sql: "DELETE FROM orders" },
        agentId: "auto-analyst",
        unattended: true,
        workingDir: null,
      }).action,
    ).toBe("deny");

    // Write on read-write DB triggers approval under 'auto', allows under 'never'
    expect(
      security.evaluateToolCall({
        toolName: "extract_dataset_by_sql",
        args: { dataSourceId: "rw-db", datasetName: "q1", sql: "INSERT INTO orders VALUES (1)" },
        agentId: "analyst",
        unattended: false,
        workingDir: null,
      }).action,
    ).toBe("require_approval");
    expect(
      security.evaluateToolCall({
        toolName: "extract_dataset_by_sql",
        args: { dataSourceId: "rw-db", datasetName: "q1", sql: "INSERT INTO orders VALUES (1)" },
        agentId: "auto-analyst",
        unattended: true,
        workingDir: null,
      }).action,
    ).toBe("allow");
  });

  it("streams real SQLite rows into DuckDB 2.0 ZSTD Parquet slot cache with cache hit and slot replacement", async () => {
    const root = mkdtempSync(join(tmpdir(), "nango-ds-"));
    tempDirs.push(root);
    const dbPath = join(root, "sample.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE orders (id INTEGER PRIMARY KEY, region TEXT, amount REAL);
      CREATE TABLE users_pii (id INTEGER PRIMARY KEY, ssn TEXT);
      INSERT INTO orders VALUES (1, 'US', 120.5), (2, 'EU', 89.0), (3, 'US', 45.25);
      INSERT INTO users_pii VALUES (1, '123-45-6789');
    `);
    db.close();

    saveDataSourceConfig(root, "local-sales", {
      name: "Local Sales",
      provider: "sqlite",
      database: dbPath,
      readOnly: true,
      tableDenylist: ["users_pii"],
    });
    const snap = loadWorkspaceSnapshot(root);
    expect(snap.dataSources.get("local-sales")?.provider).toBe("sqlite");

    const cache = new ParquetSlotCache(join(root, "data"));
    const provider = new DataSourceToolProvider({
      cache,
      getSources: () => snap.dataSources,
      resolveAuth: () => null,
    });
    const ctx = {
      sessionId: "ses_1",
      userId: "alice",
      taskId: "tsk_1",
      runId: "run_1",
      agentId: "analyst",
      workingDir: null,
      unattended: false,
      signal: new AbortController().signal,
    };

    // 1. describe_data_source hides denied tables
    const schema = (await provider.invoke(
      "describe_data_source",
      { dataSourceId: "local-sales" },
      ctx,
    )) as { tables: Array<{ name: string }> };
    expect(schema.tables.map((t) => t.name)).toEqual(["orders"]);

    // 2. First extraction streams into Parquet file with bounded preview
    const first = (await provider.invoke(
      "extract_dataset_by_sql",
      {
        dataSourceId: "local-sales",
        datasetName: "sales_all",
        sql: "SELECT id, region, amount FROM orders ORDER BY id",
        previewLimit: 2,
      },
      ctx,
    )) as {
      totalRows: number;
      returnedRows: number;
      truncated: boolean;
      cacheHit: boolean;
      virtualPath: string;
      rows: Array<{ id: number; region: string; amount: number }>;
    };
    expect(first.totalRows).toBe(3);
    expect(first.returnedRows).toBe(2);
    expect(first.truncated).toBe(true);
    expect(first.cacheHit).toBe(false);
    expect(first.virtualPath).toBe("./tmp/data/sales_all/");
    expect(first.rows[0]?.region).toBe("US");
    expect(
      existsSync(
        join(
          root,
          "data",
          "cache",
          "datasource",
          "slots",
          "alice",
          "sales_all",
          "part-001.parquet",
        ),
      ),
    ).toBe(true);

    // 3. Repeat same query hits Parquet slot cache
    const second = (await provider.invoke(
      "extract_dataset_by_sql",
      {
        dataSourceId: "local-sales",
        datasetName: "sales_all",
        sql: "SELECT id, region, amount FROM orders ORDER BY id",
        previewLimit: 2,
      },
      ctx,
    )) as { cacheHit: boolean; returnedRows: number };
    expect(second.cacheHit).toBe(true);
    expect(second.returnedRows).toBe(2);

    // 4. Different query on same slot atomically replaces prior Parquet
    const third = (await provider.invoke(
      "extract_dataset_by_sql",
      {
        dataSourceId: "local-sales",
        datasetName: "sales_all",
        sql: "SELECT id, amount FROM orders WHERE region = 'US'",
        previewLimit: 5,
      },
      ctx,
    )) as { cacheHit: boolean; replacedPrior: boolean; totalRows: number };
    expect(third.cacheHit).toBe(false);
    expect(third.replacedPrior).toBe(true);
    expect(third.totalRows).toBe(2);

    // 5. Decimal values after integer sample rows are preserved (no BIGINT truncation)
    const decRes = await cache.writeOrReadSlot({
      userId: "alice",
      dataSourceId: "local-sales",
      datasetName: "decimal_check",
      sql: "synthetic",
      maxRows: 200,
      previewLimit: 200,
      stream: async function* () {
        const rows = Array.from({ length: 105 }, (_, i) => ({
          idx: i,
          price: i < 100 ? i * 10 : 19.95,
        }));
        yield {
          columns: [
            { name: "idx", type: "unknown" },
            { name: "price", type: "unknown" },
          ],
          rows,
        };
      },
    });
    expect(decRes.rows[100]?.price).toBeCloseTo(19.95, 2);

    // 6. Agent binding isolation, optional datasetName hashing, & blocked SQLite path defense
    const isolated = new DataSourceToolProvider({
      cache,
      getSources: () => snap.dataSources,
      getAgentDataSources: (id) => (id === "analyst" ? ["local-sales"] : []),
      isPathBlocked: (p) => p.includes("nango.db"),
      resolveAuth: () => null,
    });
    await expect(
      isolated.invoke(
        "describe_data_source",
        { dataSourceId: "local-sales" },
        { ...ctx, agentId: "other-agent" },
      ),
    ).rejects.toThrow(/not found|disabled/i);

    // Optional datasetName defaults to deterministic <dataSourceId>_<sha256(sql) prefix>
    const autoNamed = (await isolated.invoke(
      "extract_dataset_by_sql",
      { dataSourceId: "local-sales", sql: "SELECT id, amount FROM orders ORDER BY id" },
      { ...ctx, agentId: "analyst" },
    )) as { datasetName: string; totalRows: number; cacheHit: boolean };
    expect(autoNamed.datasetName).toMatch(/^local-sales_[a-f0-9]{8}$/);
    expect(autoNamed.totalRows).toBeGreaterThan(0);

    const autoNamedAgain = (await isolated.invoke(
      "extract_dataset_by_sql",
      { dataSourceId: "local-sales", sql: "SELECT id, amount FROM orders ORDER BY id" },
      { ...ctx, agentId: "analyst" },
    )) as { datasetName: string; cacheHit: boolean };
    expect(autoNamedAgain.datasetName).toBe(autoNamed.datasetName);
    expect(autoNamedAgain.cacheHit).toBe(true);

    deleteDataSourceConfig(root, "local-sales");
    expect(loadWorkspaceSnapshot(root).dataSources.size).toBe(0);
  });
});
