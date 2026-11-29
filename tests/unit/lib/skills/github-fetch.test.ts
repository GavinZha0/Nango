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

  it("fetches a root-level skill via codeload tarball directly", async () => {
    const tgz = buildTarGz([
      { path: "skills-main/SKILL.md", content: VALID_SKILL_MD },
      { path: "skills-main/references/a.md", content: "hello" },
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
      packDir: "",
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://codeload.github.com/anthropics/skills/tar.gz/main",
      expect.objectContaining({ redirect: "manual" }),
    );
    expect(res.skillMdText).toBe(VALID_SKILL_MD);
    expect(res.files.map((f) => f.path)).toEqual(["references/a.md"]);
  });

  it("fetches a subfolder skill via Contents API + raw downloads without downloading the repo tarball", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/org/mega/contents/skills/demo?ref=main") {
        return new Response(
          JSON.stringify([
            {
              type: "file",
              name: "SKILL.md",
              path: "skills/demo/SKILL.md",
              size: VALID_SKILL_MD.length,
              download_url: "https://raw.githubusercontent.com/org/mega/main/skills/demo/SKILL.md",
            },
            {
              type: "dir",
              name: "references",
              path: "skills/demo/references",
            },
            {
              type: "dir",
              name: "node_modules",
              path: "skills/demo/node_modules",
            },
            {
              type: "symlink",
              name: "evil-link",
              path: "skills/demo/evil-link",
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/org/mega/contents/skills/demo/references?ref=main") {
        return new Response(
          JSON.stringify([
            {
              type: "file",
              name: "guide.md",
              path: "skills/demo/references/guide.md",
              size: 5,
              download_url: "https://raw.githubusercontent.com/org/mega/main/skills/demo/references/guide.md",
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://raw.githubusercontent.com/org/mega/main/skills/demo/SKILL.md") {
        return new Response(VALID_SKILL_MD, { status: 200 });
      }
      if (url === "https://raw.githubusercontent.com/org/mega/main/skills/demo/references/guide.md") {
        return new Response("hello", { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    });

    const res = await fetchGitHubSkillFolder({
      owner: "org",
      repo: "mega",
      ref: "main",
      packDir: "skills/demo",
    });

    expect(res.skillMdText).toBe(VALID_SKILL_MD);
    expect(res.files.map((f) => f.path)).toEqual(["references/guide.md"]);
    expect(res.files[0].content.toString("utf-8")).toBe("hello");
    expect(res.skipped).toEqual(["node_modules/"]);
    expect(res.blocked).toEqual([{ path: "evil-link", reason: "symbolic link" }]);
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes("codeload.github.com"))).toBe(false);
  });

  it("falls back to codeload tarball when Contents API is rate-limited (403/429)", async () => {
    const tgz = buildTarGz([
      { path: "skills-main/skills/demo/SKILL.md", content: VALID_SKILL_MD },
      { path: "skills-main/skills/demo/references/a.md", content: "fallback-ok" },
    ]);

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("rate limit exceeded", { status: 403 }))
      .mockResolvedValueOnce(new Response(new Uint8Array(tgz), { status: 200 }));

    const res = await fetchGitHubSkillFolder({
      owner: "anthropics",
      repo: "skills",
      ref: "main",
      packDir: "skills/demo",
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[0][0])).toContain("api.github.com/repos/anthropics/skills/contents/skills/demo");
    expect(String(fetchSpy.mock.calls[1][0])).toBe("https://codeload.github.com/anthropics/skills/tar.gz/main");
    expect(res.files[0].content.toString("utf-8")).toBe("fallback-ok");
  });

  it("does not fall back on Contents API 404 and refuses disallowed raw download hosts", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }));

    await expect(
      fetchGitHubSkillFolder({
        owner: "org",
        repo: "repo",
        ref: "main",
        packDir: "skills/missing",
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          {
            type: "file",
            name: "SKILL.md",
            path: "skills/demo/SKILL.md",
            size: 10,
            download_url: "https://169.254.169.254/latest/meta-data/",
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    await expect(
      fetchGitHubSkillFolder({
        owner: "org",
        repo: "repo",
        ref: "main",
        packDir: "skills/demo",
      }),
    ).rejects.toMatchObject({ status: 502 });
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

  it("aborts decompression when inflated tarball size exceeds maxDecompressedBytes", async () => {
    // 2 MB of zeros compresses to ~2 KB, simulating a gzip bomb.
    const bomb = buildTarGz([
      { path: "repo-main/skills/demo/SKILL.md", content: VALID_SKILL_MD },
      { path: "repo-main/big.bin", content: Buffer.alloc(2 * 1024 * 1024, 0) },
    ]);
    expect(bomb.byteLength).toBeLessThan(16 * 1024);

    await expect(
      extractSkillFromTarball(bomb, "skills/demo", {
        maxDecompressedBytes: 256 * 1024,
      }),
    ).rejects.toMatchObject({ status: 413 });

    await expect(
      discoverSkillsInTarball(bomb, {
        maxDecompressedBytes: 256 * 1024,
      }),
    ).rejects.toMatchObject({ status: 413 });
  });

  it("caps discovered SKILL.md candidates when a repo exceeds maxCandidates", async () => {
    const tgz = buildTarGz([
      { path: "repo-main/skills/a/SKILL.md", content: VALID_SKILL_MD },
      { path: "repo-main/skills/b/SKILL.md", content: VALID_SKILL_MD },
      { path: "repo-main/skills/c/SKILL.md", content: VALID_SKILL_MD },
    ]);

    await expect(
      discoverSkillsInTarball(tgz, { maxCandidates: 2 }),
    ).rejects.toMatchObject({ status: 413 });
  });

  it("deduplicates repeated file paths in a tarball without failing", async () => {
    const tgz = buildTarGz([
      { path: "repo-main/skills/demo/SKILL.md", content: VALID_SKILL_MD },
      { path: "repo-main/skills/demo/references/note.md", content: "first" },
      { path: "repo-main/skills/demo/references/note.md", content: "second" },
    ]);

    const res = await extractSkillFromTarball(tgz, "skills/demo");
    expect(res.files).toHaveLength(1);
    expect(res.files[0].path).toBe("references/note.md");
    expect(res.files[0].content.toString("utf-8")).toBe("second");

    const discovered = await discoverSkillsInTarball(
      buildTarGz([
        { path: "repo-main/skills/demo/SKILL.md", content: VALID_SKILL_MD },
        { path: "repo-main/skills/demo/SKILL.md", content: VALID_SKILL_MD },
      ]),
    );
    expect(discovered).toHaveLength(1);
  });

  it("aborts chunked streaming downloads without Content-Length when exceeding maxTarballBytes", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(600));
      },
      cancel() {
        cancelled = true;
      },
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(stream, { status: 200 }),
    );

    await expect(
      fetchGitHubSkillFolder(
        { owner: "a", repo: "b", ref: "main", packDir: "" },
        { maxTarballBytes: 1024 },
      ),
    ).rejects.toMatchObject({ status: 413 });
    expect(cancelled).toBe(true);
  });

  it("follows HTTPS GitHub redirects and blocks non-GitHub or insecure redirect targets", async () => {
    const tgz = buildTarGz([
      { path: "repo-main/SKILL.md", content: VALID_SKILL_MD },
    ]);

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: {
            location: "https://objects.githubusercontent.com/tarball/demo.tar.gz",
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array(tgz), { status: 200 }),
      );

    const ok = await fetchGitHubSkillFolder({
      owner: "a",
      repo: "b",
      ref: "main",
      packDir: "",
    });
    expect(ok.skillMdText).toBe(VALID_SKILL_MD);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "https://169.254.169.254/latest/meta-data/" },
      }),
    );

    await expect(
      fetchGitHubSkillFolder({ owner: "a", repo: "b", ref: "main", packDir: "" }),
    ).rejects.toMatchObject({ status: 502 });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "http://codeload.github.com/a/b/tar.gz/main" },
      }),
    );

    await expect(
      fetchGitHubSkillFolder({ owner: "a", repo: "b", ref: "main", packDir: "" }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it("rejects oversized SKILL.md and total helper size exceeding the 10 MB skill cap", async () => {
    const bigSkillMd = buildTarGz([
      { path: "repo-main/skills/demo/SKILL.md", content: Buffer.alloc(600 * 1024, "a") },
    ]);
    await expect(
      extractSkillFromTarball(bigSkillMd, "skills/demo"),
    ).rejects.toMatchObject({ status: 413 });

    const chunk = Buffer.alloc(450 * 1024, "x");
    const manyFiles = Array.from({ length: 25 }, (_, i) => ({
      path: `repo-main/skills/demo/references/f${i}.md`,
      content: chunk,
    }));
    const oversizedTotal = buildTarGz([
      { path: "repo-main/skills/demo/SKILL.md", content: VALID_SKILL_MD },
      ...manyFiles,
    ]);
    await expect(
      extractSkillFromTarball(oversizedTotal, "skills/demo"),
    ).rejects.toMatchObject({ status: 413 });
  });
});
