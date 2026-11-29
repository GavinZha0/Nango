import zlib from "node:zlib";
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NextRequest } from "next/server";

const { getSessionMock, downloadTarballMock, invalidateMock } = vi.hoisted(
  () => ({
    getSessionMock: vi.fn(),
    downloadTarballMock: vi.fn(),
    invalidateMock: vi.fn(),
  }),
);

vi.mock("@/lib/auth/auth-instance", () => ({ getSession: getSessionMock }));

vi.mock("@/lib/cache/invalidation", () => ({
  invalidateForSkillChange: invalidateMock,
}));

vi.mock("@/lib/skills/github-fetch.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/skills/github-fetch.server")>();
  return {
    ...actual,
    downloadGitHubTarball: downloadTarballMock,
    fetchGitHubSkillFolder: async (
      ref: Parameters<typeof actual.fetchGitHubSkillFolder>[0],
      opts?: Parameters<typeof actual.fetchGitHubSkillFolder>[1],
    ) => {
      const buf = await downloadTarballMock(ref, opts);
      return actual.extractSkillFromTarball(buf, ref.packDir);
    },
  };
});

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

import { POST } from "@/app/api/skills/import-github/route";
import { ApiError } from "@/lib/http/route-handlers";
import { db } from "@/lib/db";
import { type MockDrizzleDb } from "tests/unit/helpers";
import { EDITOR_USER, createMockSession } from "tests/unit/fixtures";

const dbMock = db as unknown as MockDrizzleDb;
const me = { ...EDITOR_USER, id: "user-1" };
const ctx = { params: Promise.resolve({}) };

function buildTarGz(entries: Array<{ path: string; content: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const data = Buffer.from(entry.content, "utf-8");
    header.write(entry.path, 0, 100, "utf-8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

const MULTI_SKILL_TAR = buildTarGz([
  {
    path: "skills-main/skills/alpha/SKILL.md",
    content: "---\nname: alpha-skill\ndescription: Alpha skill desc.\n---\n\n# Alpha\n",
  },
  {
    path: "skills-main/skills/alpha/references/note.md",
    content: "Alpha note",
  },
  {
    path: "skills-main/skills/beta/SKILL.md",
    content: "---\nname: beta-skill\ndescription: Beta skill desc.\n---\n\n# Beta\n",
  },
]);

const SINGLE_SKILL_TAR = buildTarGz([
  {
    path: "solo-v1/SKILL.md",
    content: "---\nname: solo-skill\ndescription: Solo skill.\n---\n\n# Solo\n",
  },
]);

function postGitHubImport(body: Record<string, unknown>): Promise<Response> {
  const req = new Request("http://localhost/api/skills/import-github", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
  return POST(req, ctx);
}

describe("POST /api/skills/import-github", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.$reset();
    getSessionMock.mockResolvedValue(createMockSession(me));
    storageMock.createCustom.mockResolvedValue({ id: "skill-gh-1" });
    downloadTarballMock.mockResolvedValue(MULTI_SKILL_TAR);
  });

  it("rejects unparseable input with 400", async () => {
    const res = await postGitHubImport({ input: "not-a-valid-source" });
    expect(res.status).toBe(400);
    expect(downloadTarballMock).not.toHaveBeenCalled();
  });

  it("imports directly from an npx skills add --skill command", async () => {
    dbMock.$enqueue(
      [],
      [{ id: "skill-gh-1", name: "alpha-skill", createdBy: "user-1" }],
    );

    const res = await postGitHubImport({
      input: "npx skills add org/skills --skill alpha --yes",
    });

    expect(res.status).toBe(201);
    const payload = await res.json();
    expect(payload.id).toBe("skill-gh-1");
    expect(payload.filesImported).toBe(1);
    expect(storageMock.createCustom).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "https://github.com/org/skills/tree/HEAD/skills/alpha",
      }),
    );
    expect(invalidateMock).toHaveBeenCalledWith("skill-gh-1");
  });

  it("returns candidate list when repo has multiple skills and none is specified", async () => {
    const res = await postGitHubImport({ input: "https://github.com/org/skills" });

    expect(res.status).toBe(200);
    const payload = await res.json();
    expect(payload.needsSelection).toBe(true);
    expect(payload.candidates).toEqual([
      { packDir: "skills/alpha", name: "alpha-skill", description: "Alpha skill desc." },
      { packDir: "skills/beta", name: "beta-skill", description: "Beta skill desc." },
    ]);
    expect(storageMock.createCustom).not.toHaveBeenCalled();
  });

  it("imports the chosen candidate when selectedPackDir is provided", async () => {
    dbMock.$enqueue(
      [],
      [{ id: "skill-gh-1", name: "beta-skill", createdBy: "user-1" }],
    );

    const res = await postGitHubImport({
      input: "https://github.com/org/skills",
      selectedPackDir: "skills/beta",
      selectedRef: "HEAD",
    });

    expect(res.status).toBe(201);
    expect(storageMock.createCustom).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "https://github.com/org/skills/tree/HEAD/skills/beta",
      }),
    );
  });

  it("resolves owner/repo@skill from HEAD, and falls back to git ref for tags", async () => {
    // 1. `@alpha-skill` matches a skill in HEAD
    dbMock.$enqueue(
      [],
      [{ id: "skill-gh-1", name: "alpha-skill", createdBy: "user-1" }],
    );
    const resSkill = await postGitHubImport({ input: "org/skills@alpha-skill" });
    expect(resSkill.status).toBe(201);

    // 2. `@v1.0.0` not a skill in HEAD → falls back to fetching ref `v1.0.0`
    vi.clearAllMocks();
    dbMock.$reset();
    getSessionMock.mockResolvedValue(createMockSession(me));
    storageMock.createCustom.mockResolvedValue({ id: "skill-gh-2" });
    downloadTarballMock
      .mockResolvedValueOnce(MULTI_SKILL_TAR)
      .mockResolvedValueOnce(SINGLE_SKILL_TAR);
    dbMock.$enqueue(
      [],
      [{ id: "skill-gh-2", name: "solo-skill", createdBy: "user-1" }],
    );

    const resTag = await postGitHubImport({ input: "org/solo@v1.0.0" });
    expect(resTag.status).toBe(201);
    expect(downloadTarballMock).toHaveBeenNthCalledWith(
      2,
      { owner: "org", repo: "solo", ref: "v1.0.0" },
      expect.any(Object),
    );
    expect(storageMock.createCustom).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "https://github.com/org/solo/tree/v1.0.0",
      }),
    );

    // 3. Unknown `@missing` returns 404
    downloadTarballMock
      .mockResolvedValueOnce(MULTI_SKILL_TAR)
      .mockRejectedValueOnce(new ApiError("NOT_FOUND", 404, "Not found"));
    const resMissing = await postGitHubImport({ input: "org/skills@missing" });
    expect(resMissing.status).toBe(404);
  });

  it("returns 409 on name collision and supports overwrite", async () => {
    dbMock.$enqueue([{ id: "existing-1", version: "1.0.0" }], []);

    const conflict = await postGitHubImport({
      input: "https://github.com/org/skills/tree/main/skills/alpha",
    });
    expect(conflict.status).toBe(409);

    dbMock.$reset();
    dbMock.$enqueue(
      [{ id: "existing-1", version: "1.0.0" }],
      [{ id: "existing-1", name: "alpha-skill", createdBy: "user-1" }],
    );

    const overwritten = await postGitHubImport({
      input: "https://github.com/org/skills/tree/main/skills/alpha",
      conflictStrategy: "overwrite",
    });
    expect(overwritten.status).toBe(200);
    expect(storageMock.overwriteCustom).toHaveBeenCalledWith(
      expect.objectContaining({
        skillId: "existing-1",
        source: "https://github.com/org/skills/tree/main/skills/alpha",
      }),
    );
  });
});
