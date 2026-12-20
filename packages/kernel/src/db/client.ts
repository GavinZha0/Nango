import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_SQL } from "./schema.js";

export interface KernelDb {
  readonly sqlite: DatabaseSync;
  tx<T>(fn: () => T): T;
  close(): void;
}

export function openKernelDb(dbPath: string): KernelDb {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  // allowExtension reserves sqlite-vec / FTS5 hybrid search support without changing schema.
  const sqlite = new DatabaseSync(dbPath, { allowExtension: true });
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  sqlite.exec(SCHEMA_SQL);

  return {
    sqlite,
    tx<T>(fn: () => T): T {
      sqlite.exec("BEGIN IMMEDIATE;");
      try {
        const result = fn();
        sqlite.exec("COMMIT;");
        return result;
      } catch (err) {
        sqlite.exec("ROLLBACK;");
        throw err;
      }
    },
    close() {
      sqlite.close();
    },
  };
}
