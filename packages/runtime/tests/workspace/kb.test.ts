import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecContext } from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  KbToolProvider,
  commitKbByStagingId,
  commitStagedKb,
  ensureWorkspaceScaffold,
  loadWorkspaceSnapshot,
  readKbFileRaw,
  saveKbIndex,
  stageGitHubKbUrl,
  stageLocalKbFiles,
  writeKbAssetFile,
  writeKbTextFile,
} from "../../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-kb-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeToolCtx(agentId = "analyst"): ToolExecContext {
  return {
    sessionId: "ses_1",
    userId: "local",
    taskId: "tsk_1",
    runId: "run_1",
    agentId,
    workingDir: null,
    unattended: false,
    signal: new AbortController().signal,
  };
}

describe("File-first Knowledge Base (INDEX.md, progressive disclosure, assets, write guard)", () => {
  it("loads INDEX.md, derives folder outline, serves assets, and runs progressive tools", async () => {
    const rootDir = makeTemp();
    ensureWorkspaceScaffold(rootDir);

    saveKbIndex(rootDir, "project-arch", {
      name: "Project Architecture",
      description: "Core design decisions and runbooks",
      body: "# Project Architecture\n\nOverview notes.",
    });
    writeKbTextFile(
      rootDir,
      "project-arch",
      "architecture/auth.md",
      "---\ndescription: Token auth flow\n---\n\n# Auth\n\nLine 1\nLine 2\nLine 3\n",
    );
    writeKbTextFile(
      rootDir,
      "project-arch",
      "runbooks/deploy.md",
      "# Deploy\n\nRun pnpm build before deploying.\n",
    );
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const savedAsset = writeKbAssetFile(rootDir, "project-arch", "arch.png", pngBase64);
    expect(savedAsset.path).toBe("assets/arch.png");

    // Disabled KB should not be mountable or leakable.
    saveKbIndex(rootDir, "secret-kb", {
      name: "Secret",
      description: "Hidden",
      enabled: false,
      body: "Hidden",
    });

    let snap = loadWorkspaceSnapshot(rootDir);
    const kb = snap.kbs.get("project-arch");
    expect(kb?.name).toBe("Project Architecture");
    expect(kb?.pageCount).toBe(2);
    expect(kb?.assets).toEqual(["assets/arch.png"]);
    expect(kb?.folders).toEqual([
      { folder: "architecture", pageCount: 1 },
      { folder: "runbooks", pageCount: 1 },
    ]);

    const rawImg = readKbFileRaw(rootDir, "project-arch", "assets/arch.png");
    expect(rawImg.mimeType).toBe("image/png");
    expect(rawImg.buffer.byteLength).toBeGreaterThan(0);

    const provider = new KbToolProvider({
      rootDir,
      getKbs: () => snap.kbs,
      onChanged: () => {
        snap = loadWorkspaceSnapshot(rootDir);
      },
    });
    const caps = {
      agentId: "analyst",
      userId: "local",
      kbs: ["project-arch", "secret-kb"],
      allowWrites: false,
    };
    const promptBlocks = await provider.promptBlocks(caps);
    expect(promptBlocks[0]?.text).toContain("project-arch");
    expect(promptBlocks[0]?.text).toContain("architecture (1 page)");
    expect(promptBlocks[0]?.text).not.toContain("secret-kb");

    const tools = await provider.listTools(caps);
    expect(tools.map((t) => t.name)).toEqual([
      "list_kb_pages",
      "read_kb_page",
      "search_kb",
      "write_kb_page",
    ]);

    const ctx = makeToolCtx("analyst");
    const listed = (await provider.invoke("list_kb_pages", { kbId: "project-arch" }, ctx)) as {
      pages: Array<{ path: string; description?: string }>;
    };
    expect(listed.pages[0]).toEqual({
      path: "architecture/auth.md",
      description: "Token auth flow",
    });

    const readWin = (await provider.invoke(
      "read_kb_page",
      { kbId: "project-arch", path: "architecture/auth.md", offset: 6, limit: 2 },
      ctx,
    )) as { content: string; startLine: number; endLine: number; truncated: boolean };
    expect(readWin.content).toContain("Line 1");
    expect(readWin.truncated).toBe(true);

    const hits = (await provider.invoke(
      "search_kb",
      { kbId: "project-arch", query: "pnpm build" },
      ctx,
    )) as { hits: Array<{ path: string; line: number }> };
    expect(hits.hits[0]?.path).toBe("runbooks/deploy.md");

    // Agent write updates disk and triggers snapshot reload.
    await provider.invoke(
      "write_kb_page",
      {
        kbId: "project-arch",
        path: "runbooks/rollback.md",
        content: "# Rollback\n\nRevert git tag.",
        description: "Rollback procedure",
      },
      ctx,
    );
    expect(snap.kbs.get("project-arch")?.pageCount).toBe(3);

    // Security boundaries: unbound/disabled KB & immutable _sources/ & path traversal.
    await expect(provider.invoke("list_kb_pages", { kbId: "secret-kb" }, ctx)).rejects.toThrow(
      /KB_NOT_AVAILABLE/,
    );
    await expect(
      provider.invoke(
        "write_kb_page",
        { kbId: "project-arch", path: "_sources/raw.md", content: "tamper" },
        ctx,
      ),
    ).rejects.toThrow(/_sources/);
    await expect(
      provider.invoke(
        "write_kb_page",
        { kbId: "project-arch", path: "../escape.md", content: "tamper" },
        ctx,
      ),
    ).rejects.toThrow(/Invalid KB path/);

    // _sources/ merged read-only into list_kb_pages(includeSources) + read_kb_page while write stays blocked
    writeKbTextFile(rootDir, "project-arch", "_sources/meeting.md", "# Meeting\n\nKey decision.", {
      allowSourcesWrite: true,
    });
    snap = loadWorkspaceSnapshot(rootDir);
    const srcList = (await provider.invoke(
      "list_kb_pages",
      { kbId: "project-arch", includeSources: true },
      ctx,
    )) as { ok: boolean; sources: string[] };
    expect(srcList.sources).toEqual(["_sources/meeting.md"]);
    const srcRead = (await provider.invoke(
      "read_kb_page",
      { kbId: "project-arch", path: "_sources/meeting.md" },
      ctx,
    )) as { ok: boolean; content: string };
    expect(srcRead.content).toContain("Key decision.");

    // Agent write_kb_page cannot overwrite INDEX.md or hidden dotfiles
    await expect(
      provider.invoke(
        "write_kb_page",
        { kbId: "project-arch", path: "INDEX.md", content: "hack" },
        ctx,
      ),
    ).rejects.toThrow(/index/i);
    await expect(
      provider.invoke(
        "write_kb_page",
        { kbId: "project-arch", path: ".nango-source.json", content: "{}" },
        ctx,
      ),
    ).rejects.toThrow(/Invalid KB path/i);

    // search_kb searches INDEX.md and caps per-page hits so noisy pages don't starve other pages
    const noisyBody = Array.from({ length: 10 }, (_, i) => `needle line ${i}`).join("\n");
    writeKbTextFile(rootDir, "project-arch", "a-noisy.md", noisyBody);
    writeKbTextFile(rootDir, "project-arch", "z-other.md", "needle in second page");
    writeKbTextFile(
      rootDir,
      "project-arch",
      "INDEX.md",
      "---\nname: Project Arch\n---\n\nneedle in index\n",
      {
        allowIndexWrite: true,
      },
    );
    snap = loadWorkspaceSnapshot(rootDir);
    const searchRes = (await provider.invoke(
      "search_kb",
      { kbId: "project-arch", query: "needle" },
      ctx,
    )) as { ok: boolean; hits: Array<{ path: string }> };
    const hitPaths = new Set(searchRes.hits.map((h) => h.path));
    expect(hitPaths.has("INDEX.md")).toBe(true);
    expect(hitPaths.has("a-noisy.md")).toBe(true);
    expect(hitPaths.has("z-other.md")).toBe(true);
    expect(searchRes.hits.filter((h) => h.path === "a-noisy.md").length).toBeLessThanOrEqual(3);
  });

  it("imports single KB from Local Folder and GitHub URL with xxx-2 rename on conflict", async () => {
    const rootDir = makeTemp();
    ensureWorkspaceScaffold(rootDir);

    // Missing INDEX.md is rejected
    expect(() =>
      stageLocalKbFiles([{ path: "docs/guide.md", content: "# Guide", encoding: "utf8" }]),
    ).toThrow(/INDEX\.md/);

    const staged = stageLocalKbFiles([
      {
        path: "team-wiki/INDEX.md",
        content:
          "---\nname: Team Wiki\ndescription: Shared engineering wiki\nversion: 1.0.0\n---\n\n# Team Wiki\n",
        encoding: "utf8",
      },
      {
        path: "team-wiki/guides/setup.md",
        content: "# Setup\n\nInstall pnpm.",
        encoding: "utf8",
      },
    ]);

    let snap = loadWorkspaceSnapshot(rootDir);
    const first = commitStagedKb(rootDir, staged, snap.kbs, "ask");
    expect(first.imported?.id).toBe("team-wiki");

    // Re-importing triggers conflict -> Keep Both (Rename) produces team-wiki-2 & updates frontmatter name
    snap = loadWorkspaceSnapshot(rootDir);
    const conflictRes = commitStagedKb(rootDir, staged, snap.kbs, "ask");
    expect(conflictRes.conflict?.id).toBe("team-wiki");
    expect(conflictRes.stagingId).toBeTruthy();

    const renamed = commitKbByStagingId(rootDir, conflictRes.stagingId!, snap.kbs, "rename");
    expect(renamed.imported?.id).toBe("team-wiki-2");
    expect(renamed.imported?.name).toBe("Team Wiki-2");

    snap = loadWorkspaceSnapshot(rootDir);
    expect(snap.kbs.get("team-wiki-2")?.name).toBe("Team Wiki-2");

    // GitHub URL single-KB import
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/git/trees/")) {
        return Response.json({
          tree: [
            { path: "kb/ops/INDEX.md", type: "blob", size: 60 },
            { path: "kb/ops/runbooks/oncall.md", type: "blob", size: 40 },
          ],
        });
      }
      if (url.endsWith("/INDEX.md")) {
        return new Response("---\nname: Ops KB\ndescription: Ops runbooks\n---\n\n# Ops\n");
      }
      return new Response("# On-call\n\nCheck alerts.");
    }) as typeof fetch;

    const ghStaged = await stageGitHubKbUrl(
      "https://github.com/acme/repo/tree/main/kb/ops",
      mockFetch,
    );
    const ghRes = commitStagedKb(rootDir, ghStaged, snap.kbs, "overwrite");
    expect(ghRes.imported?.id).toBe("ops-kb");
    snap = loadWorkspaceSnapshot(rootDir);
    expect(snap.kbs.get("ops-kb")?.pages).toEqual(["runbooks/oncall.md"]);

    // GitHub-imported KB marks read_kb_page & search_kb as untrustedOutput; local curated KB does not.
    const provider = new KbToolProvider({ rootDir, getKbs: () => snap.kbs });
    const localTools = await provider.listTools({
      agentId: "analyst",
      userId: "local",
      allowWrites: false,
      kbs: ["team-wiki"],
    });
    expect(localTools.find((t) => t.name === "read_kb_page")?.untrustedOutput).toBeUndefined();
    const ghTools = await provider.listTools({
      agentId: "analyst",
      userId: "local",
      allowWrites: false,
      kbs: ["ops-kb"],
    });
    expect(ghTools.find((t) => t.name === "read_kb_page")?.untrustedOutput).toBe(true);
    expect(ghTools.find((t) => t.name === "search_kb")?.untrustedOutput).toBe(true);
    const blocks = provider.promptBlocks({
      agentId: "analyst",
      userId: "local",
      allowWrites: false,
      kbs: ["ops-kb"],
    });
    expect(blocks[0]?.text).toContain("kbId/path:line");
  });
});
