import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CURRENT_SCHEMA_VERSION, MIGRATIONS } from "./schema.js";

export interface KernelDb {
  readonly sqlite: DatabaseSync;
  tx<T>(fn: () => T): T;
  close(): void;
}

function applyMigrations(sqlite: DatabaseSync): void {
  const row = sqlite.prepare("PRAGMA user_version").get() as { user_version: number };
  const currentVersion = Number(row.user_version);
  if (currentVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported SQLite schema version ${currentVersion} (expected <= ${CURRENT_SCHEMA_VERSION}). Remove nango.db to recreate from the clean baseline.`,
    );
  }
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
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  // allowExtension reserves sqlite-vec / FTS5 hybrid search support without changing schema.
  const sqlite = new DatabaseSync(dbPath, { allowExtension: true });
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA synchronous = NORMAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  try {
    applyMigrations(sqlite);
  } catch (err) {
    sqlite.close();
    throw err;
  }

  let txDepth = 0;

  const assertSyncResult = <T>(value: T): T => {
    if (
      value !== null &&
      (typeof value === "object" || typeof value === "function") &&
      typeof (value as { then?: unknown }).then === "function"
    ) {
      throw new Error("KernelDb.tx() callbacks must be synchronous");
    }
    return value;
  };

  return {
    sqlite,
    tx<T>(fn: () => T): T {
      if (txDepth > 0) {
        return assertSyncResult(fn());
      }
      sqlite.exec("BEGIN IMMEDIATE;");
      txDepth++;
      try {
        const result = assertSyncResult(fn());
        sqlite.exec("COMMIT;");
        return result;
      } catch (err) {
        try {
          sqlite.exec("ROLLBACK;");
        } catch {
          // Ignore rollback failure if SQLite already rolled back the transaction.
        }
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
