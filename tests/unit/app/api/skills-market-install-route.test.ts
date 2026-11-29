import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NextRequest } from "next/server";

const { getSessionMock, fetchGitHubSkillFolderMock, invalidateMock } = vi.hoisted(
  () => ({
    getSessionMock: vi.fn(),
    fetchGitHubSkillFolderMock: vi.fn(),
    invalidateMock: vi.fn(),
  }),
);

vi.mock("@/lib/auth/auth-instance", () => ({ getSession: getSessionMock }));

vi.mock("@/lib/cache/invalidation", () => ({
  invalidateForSkillChange: invalidateMock,
}));

vi.mock("@/lib/skills/github-fetch.server", () => ({
  fetchGitHubSkillFolder: fetchGitHubSkillFolderMock,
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

import { POST } from "@/app/api/skills/market/install/route";
import { db } from "@/lib/db";
import { type MockDrizzleDb } from "tests/unit/helpers";
import { EDITOR_USER, createMockSession } from "tests/unit/fixtures";

const dbMock = db as unknown as MockDrizzleDb;
const me = { ...EDITOR_USER, id: "user-1" };
const ctx = { params: Promise.resolve({}) };

const FRONTEND_DESIGN_MD =
  "---\nname: frontend-design\ndescription: Create distinctive frontend interfaces.\nversion: 1.0.0\n---\n\n# Frontend Design\n";

function postInstall(body: Record<string, unknown>): Promise<Response> {
  const req = new Request("http://localhost/api/skills/market/install", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
  return POST(req, ctx);
}

describe("POST /api/skills/market/install", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.$reset();
    getSessionMock.mockResolvedValue(createMockSession(me));
    storageMock.createCustom.mockResolvedValue({ id: "skill-new-1" });
    fetchGitHubSkillFolderMock.mockResolvedValue({
      skillMdText: FRONTEND_DESIGN_MD,
      files: [{ path: "LICENSE.txt", content: Buffer.from("Apache-2.0") }],
      skipped: [],
      blocked: [],
    });
  });

  it("returns 404 for an unknown marketId before touching GitHub", async () => {
    const res = await postInstall({ marketId: "does-not-exist" });

    expect(res.status).toBe(404);
    expect(fetchGitHubSkillFolderMock).not.toHaveBeenCalled();
  });

  it("installs a curated skill from GitHub and persists its GitHub URL as source", async () => {
    dbMock.$enqueue(
      [],
      [{ id: "skill-new-1", name: "frontend-design", createdBy: "user-1" }],
    );

    const res = await postInstall({ marketId: "frontend-design" });
    expect(res.status).toBe(201);

    const payload = await res.json();
    expect(payload.id).toBe("skill-new-1");
    expect(payload.filesImported).toBe(1);

    expect(fetchGitHubSkillFolderMock).toHaveBeenCalledWith(
      {
        owner: "anthropics",
        repo: "skills",
        ref: "main",
        packDir: "skills/frontend-design",
      },
      expect.any(Object),
    );
    expect(storageMock.createCustom).toHaveBeenCalledWith(
      expect.objectContaining({
        skillMd: FRONTEND_DESIGN_MD,
        source: "https://github.com/anthropics/skills/tree/main/skills/frontend-design",
        createdBy: "user-1",
      }),
    );
    expect(storageMock.putFile).toHaveBeenCalledWith(
      expect.objectContaining({
        skillId: "skill-new-1",
        path: "LICENSE.txt",
      }),
    );
    expect(invalidateMock).toHaveBeenCalledWith("skill-new-1");
  });

  it("returns 409 with conflict details when the user already owns a skill with the same name", async () => {
    dbMock.$enqueue(
      [{ id: "skill-existing", version: "0.9.0" }],
      [{ id: "binding-1" }],
    );

    const res = await postInstall({ marketId: "frontend-design" });
    expect(res.status).toBe(409);

    const payload = await res.json();
    expect(payload.details).toEqual({
      existingId: "skill-existing",
      existingName: "frontend-design",
      existingVersion: "0.9.0",
      incomingVersion: "1.0.0",
      boundAgentCount: 1,
    });
    expect(storageMock.createCustom).not.toHaveBeenCalled();
  });

  it("overwrites an existing skill when conflictStrategy is overwrite", async () => {
    dbMock.$enqueue(
      [{ id: "skill-existing", version: "0.9.0" }],
      [{ id: "skill-existing", name: "frontend-design", createdBy: "user-1" }],
    );

    const res = await postInstall({
      marketId: "frontend-design",
      conflictStrategy: "overwrite",
    });

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload.overwritten).toBe(true);
    expect(storageMock.overwriteCustom).toHaveBeenCalledWith(
      expect.objectContaining({
        skillId: "skill-existing",
        source: "https://github.com/anthropics/skills/tree/main/skills/frontend-design",
        updatedBy: "user-1",
      }),
    );
    expect(invalidateMock).toHaveBeenCalledWith("skill-existing");
  });
});
