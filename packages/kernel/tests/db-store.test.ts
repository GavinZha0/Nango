import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BlobRef } from "@nango/shared";
import {
  BlobStore,
  CURRENT_SCHEMA_VERSION,
  KernelStore,
  NangoKernel,
  SCHEMA_SQL,
  DataDirLock,
  openKernelDb,
  readDaemonOwnerInfo,
} from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-sqlite-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("node:sqlite kernel db & BlobStore", () => {
  it("enables WAL mode, creates all kernel tables, and allows extension loading handle", () => {
    const dir = makeTemp();
    const db = openKernelDb(join(dir, "nango.db"));

    const mode = db.sqlite.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    expect(mode.journal_mode.toLowerCase()).toBe("wal");

    const ver = db.sqlite.prepare("PRAGMA user_version").get() as { user_version: number };
    expect(Number(ver.user_version)).toBe(CURRENT_SCHEMA_VERSION);

    const tables = db.sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name).filter((n) => !n.startsWith("session_message_fts_"))).toEqual([
      "artifact",
      "artifact_share",
      "artifact_version",
      "audit_log",
      "inbox",
      "interaction",
      "mcp_tool_history",
      "outbox",
      "run",
      "run_event",
      "schedule_state",
      "security_audit_event",
      "session",
      "session_message_fts",
      "task",
    ]);

    // Confirm allowExtension: true was set (throws load error, NOT "disabled at database creation").
    expect(() => db.sqlite.loadExtension("nonexistent_ext_probe")).toThrow();
    try {
      db.sqlite.loadExtension("nonexistent_ext_probe");
    } catch (err) {
      expect(String(err)).not.toMatch(/disabled at database creation/i);
    }

    db.close();
  });

  it("isolates per-user sessions on v1 baseline and rejects incompatible higher schema versions (S-1)", () => {
    const dir = makeTemp();
    const dbPath = join(dir, "baseline.db");
    const db = openKernelDb(dbPath);
    const store = new KernelStore(db, new BlobStore(join(dir, "blobs")));
    expect(CURRENT_SCHEMA_VERSION).toBe(7);
    const localSes = store.createSession({ activeAgentId: "supervisor" });
    expect(localSes.userId).toBe("local");
    store.updateSession(localSes.id, { timezone: "Asia/Shanghai" });
    expect(store.getSessionOrThrow(localSes.id).timezone).toBe("Asia/Shanghai");
    const alice = store.createSession({ userId: "alice", activeAgentId: "supervisor" });
    expect(alice.userId).toBe("alice");
    expect(store.listSessions(10, { userId: "alice" }).map((s) => s.id)).toEqual([alice.id]);
    expect(store.listSessions(10, { userId: "local" }).map((s) => s.id)).toEqual([localSes.id]);
    db.close();

    // Opening a DB stamped with an older pre-S1 version (e.g. v13) fails fast instead of silently skipping.
    const stalePath = join(dir, "stale-v13.db");
    const raw = new DatabaseSync(stalePath);
    raw.exec(SCHEMA_SQL);
    raw.exec("PRAGMA user_version = 13;");
    raw.close();
    expect(() => openKernelDb(stalePath)).toThrow(/Unsupported SQLite schema version 13/);
  });

  it("externalizes oversized tool results into content-addressed BlobStore and exports markdown", () => {
    const dir = makeTemp();
    const db = openKernelDb(join(dir, "nango.db"));
    try {
      const blobs = new BlobStore(join(dir, "blobs"), 128);
      const store = new KernelStore(db, blobs);

      const session = store.createSession({ activeAgentId: "supervisor" });
      const task = store.createTask({
        sessionId: session.id,
        title: "Big Output",
        goal: "Read huge log",
      });
      const run = store.createRun({
        taskId: task.id,
        executorKind: "builtin",
        agentId: "supervisor",
      });

      const bigText = "X".repeat(1024);
      const evt = store.appendRunEvent(run.id, 1, "tool.result", {
        toolCallId: "tc_1",
        toolName: "read_file",
        result: bigText,
      });
      const payload = evt.payload as { result: string; blobRef?: BlobRef };
      expect(payload.blobRef).toBeDefined();
      expect(payload.blobRef?.sizeBytes).toBe(bigText.length);
      expect(blobs.readText(payload.blobRef!)).toBe(bigText);

      const md = store.history.exportSessionMarkdown(session.id);
      expect(md).toContain("Big Output");
      expect(md).toContain("blob:");
    } finally {
      db.close();
    }
  });

  it("keeps tx() atomic after a failed BEGIN and rejects async tx callbacks (P0-1)", () => {
    const dir = makeTemp();
    const db = openKernelDb(join(dir, "nango.db"));
    const store = new KernelStore(db, new BlobStore(join(dir, "blobs")));

    const origExec = db.sqlite.exec.bind(db.sqlite);
    let failOnce = true;
    db.sqlite.exec = ((sql: string) => {
      if (failOnce && sql.startsWith("BEGIN")) {
        failOnce = false;
        throw new Error("SQLITE_BUSY");
      }
      return origExec(sql);
    }) as typeof db.sqlite.exec;

    expect(() =>
      db.tx(() => {
        store.createSession({ userId: "alice", activeAgentId: "worker" });
      }),
    ).toThrow(/SQLITE_BUSY/);

    // Subsequent throwing transaction must still roll back and leave zero rows.
    expect(() =>
      db.tx(() => {
        store.createSession({ userId: "alice", activeAgentId: "worker" });
        throw new Error("boom");
      }),
    ).toThrow(/boom/);
    expect(store.listSessions()).toHaveLength(0);

    // Async callbacks must be rejected synchronously.
    expect(() => db.tx(async () => "nope")).toThrow(/synchronous/i);

    db.close();
  });

  it("enforces single-instance dataDir ownership via DataDirLock (K-1)", async () => {
    const dir = makeTemp();
    const k1 = new NangoKernel({ dataDir: dir });
    k1.setDaemonPort(9310);
    const ses = k1.createSession({ activeAgentId: "worker" });
    k1.store.createTask({
      sessionId: ses.id,
      title: "Active",
      goal: "Stay running",
      status: "running",
    });

    expect(readDaemonOwnerInfo(dir)).toMatchObject({ pid: process.pid, port: 9310 });

    // Second kernel on same dataDir must fail fast without modifying any row.
    expect(() => new NangoKernel({ dataDir: dir })).toThrow(/already owned.*port=9310/);
    expect(() => DataDirLock.acquire(dir)).toThrow(/already owned/);
    expect(k1.store.listTasks({ sessionId: ses.id })[0]?.status).toBe("running");

    await k1.shutdown();
    expect(readDaemonOwnerInfo(dir)).toBeNull();

    // After clean release, a new kernel acquires ownership cleanly.
    const k2 = new NangoKernel({ dataDir: dir });
    expect(readDaemonOwnerInfo(dir)?.pid).toBe(process.pid);
    await k2.shutdown();
  });
});
