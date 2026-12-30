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
  SCHEMA_SQL,
  openKernelDb,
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
    expect(CURRENT_SCHEMA_VERSION).toBe(5);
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
});
