import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startTestRuntime } from "@nango/testkit/runtime";
import { describe, expect, it } from "vitest";

describe("L2 Domain: SQLite datasource gateway & path jail", () => {
  it("tests connection, discovers tables, caches schema, and blocks SQLite paths inside dataDir", async () => {
    const rt = await startTestRuntime();
    const admin = await rt.admin();

    const dbPath = join(rt.root.spaceDir, "sales.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE orders (id INTEGER PRIMARY KEY, amount REAL);
      CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT);
    `);
    db.close();

    const saveRes = await admin.put("/api/workspace/data-sources/sales-db", {
      name: "Sales DB",
      provider: "sqlite",
      database: dbPath,
    });
    expect(saveRes.status).toBe(200);

    const testRes = await admin.post<{ ok: boolean }>("/api/data-sources/test", {
      id: "sales-db",
      name: "Sales DB",
      provider: "sqlite",
      database: dbPath,
    });
    expect(testRes.status).toBe(200);
    expect(testRes.body.ok).toBe(true);

    const tablesRes = await admin.post<{ tables: string[]; fetchedAt: string }>(
      "/api/data-sources/tables",
      {
        id: "sales-db",
        name: "Sales DB",
        provider: "sqlite",
        database: dbPath,
      },
    );
    expect(tablesRes.status).toBe(200);
    expect(tablesRes.body.tables.sort()).toEqual(["customers", "orders"]);

    const cachedRes = await admin.get<{ tables: string[]; fetchedAt: string | null }>(
      "/api/data-sources/sales-db/tables",
    );
    expect(cachedRes.status).toBe(200);
    expect(cachedRes.body.tables.sort()).toEqual(["customers", "orders"]);
    expect(cachedRes.body.fetchedAt).toBeTruthy();

    // SECURITY: Layer 1 path jail must block opening kernel's internal nango.db as a data source.
    const blockedRes = await admin.post("/api/data-sources/test", {
      provider: "sqlite",
      database: join(rt.root.dataDir, "nango.db"),
    });
    expect(blockedRes.status).toBe(403);
  });
});
