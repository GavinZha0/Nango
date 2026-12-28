// OS-released single-instance ownership lock for a Nango data directory.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NangoError } from "@nango/shared";

export interface DaemonOwnerInfo {
  pid: number;
  port?: number;
  startedAt: string;
  dataDir: string;
}

export class DataDirLock {
  readonly dataDir: string;
  readonly lockPath: string;
  readonly infoPath: string;
  private sqlite: DatabaseSync | null;
  private info: DaemonOwnerInfo;
  private released = false;

  private constructor(
    dataDir: string,
    lockPath: string,
    infoPath: string,
    sqlite: DatabaseSync,
    info: DaemonOwnerInfo,
  ) {
    this.dataDir = dataDir;
    this.lockPath = lockPath;
    this.infoPath = infoPath;
    this.sqlite = sqlite;
    this.info = info;
  }

  static acquire(dataDir: string): DataDirLock {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const lockPath = join(dataDir, "daemon.lock");
    const infoPath = join(dataDir, "daemon.json");

    // CONTRACT: Hold an OS-released SQLite EXCLUSIVE lock for the lifetime of the daemon process
    // before opening mutable stores, migrations, recovery, or triggers.
    const sqlite = new DatabaseSync(lockPath);
    const startedAt = new Date().toISOString();
    try {
      sqlite.exec("PRAGMA busy_timeout = 0;");
      sqlite.exec("PRAGMA journal_mode = DELETE;");
      sqlite.exec("PRAGMA locking_mode = EXCLUSIVE;");
      sqlite.exec("BEGIN IMMEDIATE;");
      try {
        sqlite.exec(
          `CREATE TABLE IF NOT EXISTS owner (
             id INTEGER PRIMARY KEY CHECK (id = 1),
             pid INTEGER NOT NULL,
             started_at TEXT NOT NULL
           );`,
        );
        sqlite
          .prepare(`INSERT OR REPLACE INTO owner (id, pid, started_at) VALUES (1, ?, ?)`)
          .run(process.pid, startedAt);
        sqlite.exec("COMMIT;");
      } catch (err) {
        try {
          sqlite.exec("ROLLBACK;");
        } catch {
          // Ignore rollback failure when BEGIN/COMMIT already failed.
        }
        throw err;
      }
    } catch (err) {
      try {
        sqlite.close();
      } catch {
        // Ignore close failure on lock contention.
      }
      const existing = readDaemonOwnerInfo(dataDir);
      const detail = existing
        ? `pid=${existing.pid}${existing.port ? `, port=${existing.port}` : ""}`
        : err instanceof Error
          ? err.message
          : String(err);
      throw new NangoError(
        "INVALID_STATE",
        `Data directory '${dataDir}' is already owned by another Nango daemon (${detail})`,
      );
    }

    const info: DaemonOwnerInfo = { pid: process.pid, startedAt, dataDir };
    const lock = new DataDirLock(dataDir, lockPath, infoPath, sqlite, info);
    lock.writeInfo();
    return lock;
  }

  getOwnerInfo(): DaemonOwnerInfo {
    return { ...this.info };
  }

  setPort(port: number): void {
    if (this.released) return;
    this.info = { ...this.info, port };
    this.writeInfo();
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    try {
      if (existsSync(this.infoPath)) {
        const current = readDaemonOwnerInfo(this.dataDir);
        if (!current || current.pid === this.info.pid) {
          rmSync(this.infoPath, { force: true });
        }
      }
    } catch {
      // Best-effort cleanup of owner metadata.
    }
    try {
      this.sqlite?.close();
    } finally {
      this.sqlite = null;
    }
  }

  private writeInfo(): void {
    const tmp = `${this.infoPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.info, null, 2), { mode: 0o600 });
    renameSync(tmp, this.infoPath);
  }
}

export function readDaemonOwnerInfo(dataDir: string): DaemonOwnerInfo | null {
  const infoPath = join(dataDir, "daemon.json");
  if (!existsSync(infoPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(infoPath, "utf8")) as Partial<DaemonOwnerInfo>;
    if (typeof raw.pid !== "number" || typeof raw.startedAt !== "string") return null;
    return {
      pid: raw.pid,
      ...(typeof raw.port === "number" ? { port: raw.port } : {}),
      startedAt: raw.startedAt,
      dataDir: typeof raw.dataDir === "string" ? raw.dataDir : dataDir,
    };
  } catch {
    return null;
  }
}
