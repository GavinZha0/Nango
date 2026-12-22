import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "./schema.js";

export interface KernelDb {
  readonly sqlite: DatabaseSync;
  tx<T>(fn: () => T): T;
  close(): void;
}

function applyMigrations(sqlite: DatabaseSync): void {
  const row = sqlite.prepare("PRAGMA user_version").get() as { user_version: number };
  const currentVersion = Number(row.user_version);
  for (const m of MIGRATIONS) {
    if (m.version > currentVersion) {
      sqlite.exec("BEGIN IMMEDIATE;");
      try {
        sqlite.exec(m.sql);
        sqlite.exec(`PRAGMA user_version = ${m.version};`);
        sqlite.exec("COMMIT;");
      } catch (err) {
        sqlite.exec("ROLLBACK;");
        throw err;
      }
    }
  }
}

export function openKernelDb(dbPath: string): KernelDb {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  // allowExtension reserves sqlite-vec / FTS5 hybrid search support without changing schema.
  const sqlite = new DatabaseSync(dbPath, { allowExtension: true });
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA synchronous = NORMAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  applyMigrations(sqlite);

  let txDepth = 0;

  return {
    sqlite,
    tx<T>(fn: () => T): T {
      if (txDepth > 0) return fn();
      txDepth++;
      sqlite.exec("BEGIN IMMEDIATE;");
      try {
        const result = fn();
        sqlite.exec("COMMIT;");
        return result;
      } catch (err) {
        sqlite.exec("ROLLBACK;");
        throw err;
      } finally {
        txDepth--;
      }
    },
    close() {
      sqlite.close();
    },
  };
}
