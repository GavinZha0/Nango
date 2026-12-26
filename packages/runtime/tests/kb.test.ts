import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolExecContext } from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  KbToolProvider,
  ensureWorkspaceScaffold,
  formatAvailableKbsPrompt,
  loadWorkspaceSnapshot,
  readKbFileRaw,
  saveKbIndex,
  writeKbAssetFile,
  writeKbTextFile,
} from "../src/index.js";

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

    const prompt = formatAvailableKbsPrompt([...snap.kbs.values()]);
    expect(prompt).toContain("project-arch");
    expect(prompt).toContain("architecture (1 page)");
    expect(prompt).not.toContain("secret-kb");

    const provider = new KbToolProvider({
      rootDir,
      getKbs: () => snap.kbs,
      onChanged: () => {
        snap = loadWorkspaceSnapshot(rootDir);
      },
    });
    const tools = await provider.listTools({
      agentId: "analyst",
      userId: "local",
      kbs: ["project-arch", "secret-kb"],
      allowWrites: false,
    });
    expect(tools.map((t) => t.name)).toEqual([
      "list_kb_pages",
      "read_kb_page",
      "search_kb",
      "write_kb_page",
    ]);

    const ctx = makeToolCtx("analyst");
    const listed = (await provider.invoke("list_kb_pages", { kb_name: "project-arch" }, ctx)) as {
      ok: boolean;
      pages: Array<{ path: string; description?: string }>;
    };
    expect(listed.ok).toBe(true);
    expect(listed.pages[0]).toEqual({
      path: "architecture/auth.md",
      description: "Token auth flow",
    });

    const readWin = (await provider.invoke(
      "read_kb_page",
      { kb_name: "project-arch", page_path: "architecture/auth.md", offset: 6, limit: 2 },
      ctx,
    )) as { ok: boolean; content: string; startLine: number; endLine: number; truncated: boolean };
    expect(readWin.ok).toBe(true);
    expect(readWin.content).toContain("Line 1");
    expect(readWin.truncated).toBe(true);

    const hits = (await provider.invoke(
      "search_kb",
      { kb_name: "project-arch", query: "pnpm build" },
      ctx,
    )) as { ok: boolean; hits: Array<{ path: string; line: number }> };
    expect(hits.ok).toBe(true);
    expect(hits.hits[0]?.path).toBe("runbooks/deploy.md");

    // Agent write updates disk and triggers snapshot reload.
    await provider.invoke(
      "write_kb_page",
      {
        kb_name: "project-arch",
        page_path: "runbooks/rollback.md",
        content: "# Rollback\n\nRevert git tag.",
        description: "Rollback procedure",
      },
      ctx,
    );
    expect(snap.kbs.get("project-arch")?.pageCount).toBe(3);

    // Security boundaries: unbound/disabled KB & immutable _sources/ & path traversal.
    await expect(provider.invoke("list_kb_pages", { kb_name: "secret-kb" }, ctx)).rejects.toThrow(
      /KB_NOT_AVAILABLE/,
    );
    await expect(
      provider.invoke(
        "write_kb_page",
        { kb_name: "project-arch", page_path: "_sources/raw.md", content: "tamper" },
        ctx,
      ),
    ).rejects.toThrow(/_sources/);
    await expect(
      provider.invoke(
        "write_kb_page",
        { kb_name: "project-arch", page_path: "../escape.md", content: "tamper" },
        ctx,
      ),
    ).rejects.toThrow(/Invalid KB path/);
  });
});
