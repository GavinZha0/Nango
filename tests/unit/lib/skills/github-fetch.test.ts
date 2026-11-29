import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  discoverSkillsInTarball,
  extractSkillFromTarball,
  fetchGitHubSkillFolder,
  matchSkillCandidate,
} from "@/lib/skills/github-fetch.server";

interface TarFixtureEntry {
  path: string;
  content?: string | Buffer;
  type?: "file" | "symlink";
  linkname?: string;
}

/**
 * Build a minimal USTAR `.tar.gz` buffer in memory so tarball extraction tests
 * never touch the host filesystem.
 */
function buildTarGz(entries: TarFixtureEntry[]): Buffer {
  const blocks: Buffer[] = [];

  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const isSymlink = entry.type === "symlink";
    const data = isSymlink
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content ?? "", "utf-8");

    header.write(entry.path, 0, 100, "utf-8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156); // checksum placeholder
    header.write(isSymlink ? "2" : "0", 156, 1, "ascii");
    if (isSymlink && entry.linkname) {
      header.write(entry.linkname, 157, 100, "utf-8");
    }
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

  // Two 512-byte NUL blocks mark tar EOF.
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

const VALID_SKILL_MD =
  "---\nname: demo-skill\ndescription: A demo skill for tests.\n---\n\n# Demo\n";

describe("skills/github-fetch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("extracts only the requested packDir, ignores sibling folders and noise", async () => {
    const tgz = buildTarGz([
      { path: "repo-main/README.md", content: "# Root readme" },
      { path: "repo-main/skills/other/SKILL.md", content: VALID_SKILL_MD },
      { path: "repo-main/skills/demo/SKILL.md", content: VALID_SKILL_MD },
      { path: "repo-main/skills/demo/references/guide.md", content: "Guide body" },
      { path: "repo-main/skills/demo/.DS_Store", content: "junk" },
      { path: "repo-main/skills/demo/__pycache__/x.pyc", content: "junk" },
    ]);

    const res = await extractSkillFromTarball(tgz, "skills/demo");

    expect(res.skillMdText).toBe(VALID_SKILL_MD);
    expect(res.files.map((f) => f.path)).toEqual(["references/guide.md"]);
    expect(res.files[0].content.toString("utf-8")).toBe("Guide body");
    expect(res.skipped).toEqual([".DS_Store", "__pycache__/x.pyc"]);
    expect(res.blocked).toEqual([]);
  });

  it("extracts repo root when packDir is empty", async () => {
    const tgz = buildTarGz([
      { path: "my-skill-main/SKILL.md", content: VALID_SKILL_MD },
      { path: "my-skill-main/LICENSE", content: "MIT" },
    ]);

    const res = await extractSkillFromTarball(tgz, "");

    expect(res.skillMdText).toBe(VALID_SKILL_MD);
    expect(res.files.map((f) => f.path)).toEqual(["LICENSE"]);
    expect(res.blocked).toEqual([]);
  });

  it("records blocked file types and symlinks without writing anything", async () => {
    const tgz = buildTarGz([
      { path: "repo-main/skills/demo/SKILL.md", content: VALID_SKILL_MD },
      { path: "repo-main/skills/demo/docs/sample.pdf", content: "%PDF-1.4" },
      {
        path: "repo-main/skills/demo/evil-link",
        type: "symlink",
        linkname: "/etc/passwd",
      },
    ]);

    const res = await extractSkillFromTarball(tgz, "skills/demo");

    expect(res.files).toEqual([]);
    expect(res.blocked).toEqual([
      { path: "docs/sample.pdf", reason: "PDF document" },
      { path: "evil-link", reason: "symbolic link" },
    ]);
  });

  it("rejects files exceeding the 512 KB per-file cap", async () => {
    const tgz = buildTarGz([
      { path: "repo-main/skills/demo/SKILL.md", content: VALID_SKILL_MD },
      {
        path: "repo-main/skills/demo/references/big.md",
        content: Buffer.alloc(600 * 1024, "a"),
      },
    ]);

    await expect(extractSkillFromTarball(tgz, "skills/demo")).rejects.toMatchObject({
      status: 413,
    });
  });

  it("fetches and unpacks a GitHub tarball via fetch", async () => {
    const tgz = buildTarGz([
      { path: "skills-main/skills/demo/SKILL.md", content: VALID_SKILL_MD },
      { path: "skills-main/skills/demo/references/a.md", content: "hello" },
    ]);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Uint8Array(tgz), {
        status: 200,
        headers: { "content-length": String(tgz.byteLength) },
      }),
    );

    const res = await fetchGitHubSkillFolder({
      owner: "anthropics",
      repo: "skills",
      ref: "main",
      packDir: "skills/demo",
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://codeload.github.com/anthropics/skills/tar.gz/main",
      expect.objectContaining({ redirect: "follow" }),
    );
    expect(res.skillMdText).toBe(VALID_SKILL_MD);
    expect(res.files.map((f) => f.path)).toEqual(["references/a.md"]);
  });

  it("maps GitHub 404 to 404 ApiError and oversized archives to 413", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("Not Found", { status: 404 }),
    );

    await expect(
      fetchGitHubSkillFolder({
        owner: "nobody",
        repo: "missing",
        ref: "main",
        packDir: "",
      }),
    ).rejects.toMatchObject({ status: 404 });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(new Uint8Array(1024), {
        status: 200,
        headers: { "content-length": "999999999" },
      }),
    );

    await expect(
      fetchGitHubSkillFolder(
        { owner: "a", repo: "b", ref: "main", packDir: "" },
        { maxTarballBytes: 1024 },
      ),
    ).rejects.toMatchObject({ status: 413 });
  });

  it("discovers multiple skills in a tarball and matches by name, basename, or packDir", async () => {
    const tgz = buildTarGz([
      { path: "repo-main/README.md", content: "# Root" },
      {
        path: "repo-main/skills/react-best-practices/SKILL.md",
        content:
          "---\nname: vercel-react-best-practices\ndescription: React perf rules.\n---\n\nBody\n",
      },
      {
        path: "repo-main/skills/writing/SKILL.md",
        content: "---\nname: writing-guidelines\ndescription: Writing tips.\n---\n\nBody\n",
      },
      {
        path: "repo-main/.hidden/SKILL.md",
        content: "---\nname: hidden\ndescription: Should be skipped.\n---\n",
      },
    ]);

    const discovered = await discoverSkillsInTarball(tgz);
    expect(discovered).toEqual([
      {
        packDir: "skills/react-best-practices",
        name: "vercel-react-best-practices",
        description: "React perf rules.",
      },
      {
        packDir: "skills/writing",
        name: "writing-guidelines",
        description: "Writing tips.",
      },
    ]);

    expect(matchSkillCandidate(discovered, "vercel-react-best-practices")?.packDir).toBe(
      "skills/react-best-practices",
    );
    expect(matchSkillCandidate(discovered, "react-best-practices")?.packDir).toBe(
      "skills/react-best-practices",
    );
    expect(matchSkillCandidate(discovered, "skills/writing")?.packDir).toBe(
      "skills/writing",
    );
    expect(matchSkillCandidate(discovered, "nonexistent")).toBeNull();
  });
});
