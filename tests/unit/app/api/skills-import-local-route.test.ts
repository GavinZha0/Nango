import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const { getSessionMock } = vi.hoisted(() => ({ getSessionMock: vi.fn() }));

vi.mock("@/lib/auth/auth-instance", () => ({ getSession: getSessionMock }));

vi.mock("@/lib/cache/invalidation", () => ({
  invalidateForSkillChange: vi.fn(),
}));

vi.mock("@/lib/db", async () => {
  const { createDrizzleMock } = await import("tests/unit/helpers");
  return { db: createDrizzleMock() };
});

const { storageMock } = vi.hoisted(() => ({
  storageMock: {
    createCustom: vi.fn(),
    overwriteCustom: vi.fn(),
    putFile: vi.fn(),
  },
}));

vi.mock("@/lib/skills/storage", () => ({
  getDbSkillStorage: () => storageMock,
}));

import { POST } from "@/app/api/skills/import-local/route";
import { db } from "@/lib/db";
import { type MockDrizzleDb } from "tests/unit/helpers";
import { EDITOR_USER, createMockSession } from "tests/unit/fixtures";

const dbMock = db as unknown as MockDrizzleDb;
const me = { ...EDITOR_USER, id: "user-1" };
const ctx = { params: Promise.resolve({}) };

async function callImportLocal(body: Record<string, unknown>): Promise<Response> {
  const req = new Request("http://localhost/api/skills/import-local", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
  return POST(req, ctx);
}

describe("POST /api/skills/import-local", () => {
  let tmpDir: string;
  const origDesktop = process.env.NANGO_DESKTOP;

  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.$reset();
    getSessionMock.mockResolvedValue(createMockSession(me));
    storageMock.createCustom.mockResolvedValue({ id: "skill-1" });
    storageMock.overwriteCustom.mockResolvedValue(undefined);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nango-skill-local-"));
    process.env.NANGO_DESKTOP = "1";
  });

  afterEach(() => {
    if (origDesktop === undefined) {
      delete process.env.NANGO_DESKTOP;
    } else {
      process.env.NANGO_DESKTOP = origDesktop;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("refuses local directory import outside Nango Desktop", async () => {
    delete process.env.NANGO_DESKTOP;

    const res = await callImportLocal({ dirPath: tmpDir });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toMatch(/Nango Desktop/);
  });

  it("reads a local folder, skips noise, and persists dirPath into source", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "SKILL.md"),
      "---\nname: local-demo\ndescription: Imported from local folder.\nversion: 1.3.0\n---\n\nbody\n",
      "utf8",
    );
    fs.mkdirSync(path.join(tmpDir, "references"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "references", "guide.md"), "# Guide\n", "utf8");
    fs.mkdirSync(path.join(tmpDir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    dbMock.$enqueue([], [
      { id: "skill-1", name: "local-demo", source: tmpDir, version: "1.3.0", createdBy: "user-1" },
    ]);

    const res = await callImportLocal({ dirPath: tmpDir });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.filesImported).toBe(1);
    expect(body.skipped).toEqual([".git/"]);
    expect(storageMock.createCustom).toHaveBeenCalledWith(
      expect.objectContaining({
        source: tmpDir,
        visibility: "private",
        createdBy: "user-1",
      }),
    );
    expect(storageMock.putFile).toHaveBeenCalledWith(
      expect.objectContaining({
        skillId: "skill-1",
        path: "references/guide.md",
        contentType: "text/markdown",
      }),
    );
  });

  it("returns 409 with existingVersion and incomingVersion on name conflict", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "SKILL.md"),
      "---\nname: local-demo\ndescription: Imported from local folder.\nversion: 1.1.0\n---\n\nbody\n",
      "utf8",
    );

    dbMock.$enqueue(
      [{ id: "skill-existing", version: "1.4.0" }],
      [{ id: "tool-1" }],
    );

    const res = await callImportLocal({ dirPath: tmpDir });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.details).toEqual({
      existingId: "skill-existing",
      existingName: "local-demo",
      existingVersion: "1.4.0",
      incomingVersion: "1.1.0",
      boundAgentCount: 1,
    });
  });

  it("overwrites existing skill and updates source to the selected dirPath", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "SKILL.md"),
      "---\nname: local-demo\ndescription: Upgraded skill.\nversion: 2.0.0\n---\n\nbody\n",
      "utf8",
    );

    dbMock.$enqueue(
      [{ id: "skill-existing", version: "1.4.0" }],
      [{ id: "skill-existing", name: "local-demo", version: "2.0.0", source: tmpDir }],
    );

    const res = await callImportLocal({
      dirPath: tmpDir,
      conflictStrategy: "overwrite",
    });

    expect(res.status).toBe(200);
    expect(storageMock.overwriteCustom).toHaveBeenCalledWith(
      expect.objectContaining({
        skillId: "skill-existing",
        source: tmpDir,
        updatedBy: "user-1",
      }),
    );
  });

  it("rejects blocked file types in the local folder before writing", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "SKILL.md"),
      "---\nname: local-demo\ndescription: Has blocked file.\n---\n\nbody\n",
      "utf8",
    );
    fs.writeFileSync(path.join(tmpDir, "tool.exe"), "MZ", "utf8");

    const res = await callImportLocal({ dirPath: tmpDir });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(/tool\.exe.*executable file/);
    expect(storageMock.createCustom).not.toHaveBeenCalled();
  });
});
