import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getSessionMock } = vi.hoisted(() => ({ getSessionMock: vi.fn() }));

vi.mock("@/lib/auth/auth-instance", () => ({ getSession: getSessionMock }));

vi.mock("@/lib/db", async () => {
  const { createDrizzleMock } = await import("tests/unit/helpers");
  return { db: createDrizzleMock() };
});

import { db } from "@/lib/db";
import type { MockDrizzleDb } from "tests/unit/helpers";
import { createMockRequest } from "tests/unit/helpers";
import {
  createMockSession,
  createMockUser,
  REGULAR_USER,
} from "tests/unit/fixtures";

import { POST as importLocalKb } from "@/app/api/kb/import-local/route";

const dbMock = db as unknown as MockDrizzleDb;
const OWNER_ID = "user-owner-1";
const COLLECTION_ID = "22222222-2222-2222-2222-222222222222";
const noParams = { params: Promise.resolve({}) };

let tmpRoot: string;
const prevDesktopEnv = process.env.NANGO_DESKTOP;

async function postLocal(body: Record<string, unknown>): Promise<Response> {
  return importLocalKb(
    createMockRequest("/api/kb/import-local", { method: "POST", body }),
    noParams,
  );
}

beforeEach(async () => {
  process.env.NANGO_DESKTOP = "1";
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nango-kb-local-"));
  dbMock.$reset();
  getSessionMock.mockResolvedValue(
    createMockSession(createMockUser({ id: OWNER_ID, role: "editor" })),
  );
});

afterEach(async () => {
  if (prevDesktopEnv === undefined) {
    delete process.env.NANGO_DESKTOP;
  } else {
    process.env.NANGO_DESKTOP = prevDesktopEnv;
  }
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe("POST /api/kb/import-local", () => {
  it("403s outside Nango Desktop", async () => {
    delete process.env.NANGO_DESKTOP;
    const res = await postLocal({ dirPath: tmpRoot });
    expect(res.status).toBe(403);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });

  it("403s a consumer user", async () => {
    getSessionMock.mockResolvedValue(createMockSession(REGULAR_USER));
    const res = await postLocal({ dirPath: tmpRoot });
    expect(res.status).toBe(403);
  });

  it("imports a local folder, skips noise/images, and records source path", async () => {
    const dir = path.join(tmpRoot, "Telecom KPIs");
    await fs.mkdir(path.join(dir, "wireless"), { recursive: true });
    await fs.mkdir(path.join(dir, ".obsidian"), { recursive: true });
    await fs.writeFile(path.join(dir, "index.md"), "# Overview\n\nCore KPI handbook.\n");
    await fs.writeFile(path.join(dir, "wireless", "rrc.md"), "RRC setup success rate.\n");
    await fs.writeFile(path.join(dir, ".obsidian", "app.json"), "{}");
    await fs.writeFile(path.join(dir, "diagram.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    dbMock.$enqueue([], [{ id: COLLECTION_ID, name: "telecom-kpis", source: dir }], []);

    const res = await postLocal({ dirPath: dir });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      id: string;
      name: string;
      source: string;
      pagesImported: number;
      skipped: string[];
    };
    expect(body.id).toBe(COLLECTION_ID);
    expect(body.pagesImported).toBe(2);
    expect(body.skipped).toEqual([".obsidian/", "diagram.png"]);

    const insertedCollection = dbMock._chain.values.mock.calls[0][0] as Record<string, unknown>;
    expect(insertedCollection.name).toBe("telecom-kpis");
    expect(insertedCollection.source).toBe(dir);
  });

  it("returns 409 with corpus diff and overwrites while updating source", async () => {
    const dir = path.join(tmpRoot, "net-ops");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "same.md"), "Unchanged.\n");
    await fs.writeFile(path.join(dir, "changed.md"), "Updated body.\n");
    await fs.writeFile(path.join(dir, "new.md"), "Fresh page.\n");

    const updatedAt = new Date("2026-11-28T12:00:00.000Z");
    const existing = {
      id: COLLECTION_ID,
      name: "net-ops",
      enabled: true,
      visibility: "private",
      createdBy: OWNER_ID,
      updatedAt,
    };

    dbMock.$enqueue(
      [existing],
      [{ count: 1 }],
      [
        { path: "same.md", content: "Unchanged.\n" },
        { path: "changed.md", content: "Old body.\n" },
        { path: "dropped.md", content: "Gone.\n" },
      ],
    );

    const conflictRes = await postLocal({ dirPath: dir });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { details: Record<string, unknown> };
    expect(conflictBody.details).toEqual({
      existingId: COLLECTION_ID,
      existingName: "net-ops",
      canOverwrite: true,
      enabled: true,
      boundAgentCount: 1,
      existingPageCount: 3,
      existingUpdatedAt: updatedAt.toISOString(),
      incomingPageCount: 3,
      addedPages: 1,
      updatedPages: 1,
      unchangedPages: 1,
      removedPages: 1,
    });

    dbMock.$reset();
    dbMock.$enqueue([existing], [{ ...existing, source: dir }], [], []);

    const overwriteRes = await postLocal({
      dirPath: dir,
      conflictStrategy: "overwrite",
    });
    expect(overwriteRes.status).toBe(200);
    expect(dbMock._chain.set.mock.calls[0][0]).toEqual({
      updatedBy: OWNER_ID,
      updatedAt: expect.any(Date),
      source: dir,
    });
  });

  it("400s when the folder contains no importable text files", async () => {
    const dir = path.join(tmpRoot, "empty-kb");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "photo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const res = await postLocal({ dirPath: dir });
    expect(res.status).toBe(400);
    expect(dbMock.transaction).not.toHaveBeenCalled();
  });
});
