import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpHubToolProvider } from "@nango/domain-mcp-hub";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  NangoError,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_NAME_MAX_LENGTH,
  validateSkillStandard,
  type ToolExecContext,
} from "@nango/shared";
import {
  SkillToolProvider,
  WorkspaceManager,
  commitByStagingId,
  commitStagedSkills,
  deleteSkillDir,
  deleteSkillHelperPath,
  parseGitHubUrl,
  parseNpxSkillsArgs,
  readSkillHelperFile,
  renameSkillHelperPath,
  saveRawSkillMd,
  stageGitHubUrl,
  stageLocalFiles,
  stageMcpSkillFiles,
  writeSkillHelperFile,
} from "../../src/index.js";

function makeExecCtx(agentId = "agent-1", userId = "user-1"): ToolExecContext {
  return {
    agentId,
    userId,
    taskId: "task-1",
    runId: "run-1",
    sessionId: "session-1",
    workingDir: process.cwd(),
    unattended: false,
    signal: new AbortController().signal,
  };
}

describe("Skills file operations & loader", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "nango-skills-test-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("saves, loads, edits, renames, toggles, and deletes skill files safely", () => {
    const rawMd = `---
name: Deploy Helper
description: Helps deploy services cleanly
version: 1.2.0
scripts-on-ssh:
  - deploy.sh
scripts-on-db:
  - scripts/migrate.sql
---

# Deploy Helper
Follow the checklist.
`;
    saveRawSkillMd(rootDir, "deploy-helper", rawMd);
    writeSkillHelperFile(rootDir, "deploy-helper", "scripts/deploy.sh", "#!/bin/sh\necho ok\n");
    writeSkillHelperFile(rootDir, "deploy-helper", "references/guide.md", "# Guide\n");

    const loader = new WorkspaceManager(rootDir);
    const snap = loader.getSnapshot();
    const skill = snap.skills.get("deploy-helper");
    expect(skill).toBeDefined();
    expect(skill?.name).toBe("Deploy Helper");
    expect(skill?.scriptsOnSsh).toEqual(["scripts/deploy.sh"]);
    expect(skill?.scriptsOnDb).toEqual(["scripts/migrate.sql"]);
    expect(skill?.files.sort()).toEqual(["references/guide.md", "scripts/deploy.sh"]);

    const loadedGuide = readSkillHelperFile(rootDir, "deploy-helper", "references/guide.md");
    expect(loadedGuide.encoding).toBe("utf8");
    expect(loadedGuide.content).toBe("# Guide\n");

    // Binary NUL detection
    writeFileSync(
      join(rootDir, "skills", "deploy-helper", "assets.bin"),
      Buffer.from([0, 1, 2, 3]),
    );
    const binFile = readSkillHelperFile(rootDir, "deploy-helper", "assets.bin");
    expect(binFile.encoding).toBe("base64");

    // Rename & delete helper files
    renameSkillHelperPath(rootDir, "deploy-helper", "references/guide.md", "references/runbook.md");
    expect(readSkillHelperFile(rootDir, "deploy-helper", "references/runbook.md").content).toBe(
      "# Guide\n",
    );
    deleteSkillHelperPath(rootDir, "deploy-helper", "references/runbook.md");

    // Supports version inside nested metadata block (Agent Skills spec)
    saveRawSkillMd(
      rootDir,
      "vercel-optimize",
      `---\nname: vercel-optimize\ndescription: Vercel optimization\nmetadata:\n  version: "1.2.0"\n---\n\nBody\n`,
    );
    expect(loader.reload().skills.get("vercel-optimize")?.version).toBe("1.2.0");

    // Directory name is canonical skill id even if frontmatter sets a different id
    saveRawSkillMd(
      rootDir,
      "dir-canonical",
      `---\nid: conflicting-id\nname: Canonical Dir\n---\n\nBody\n`,
    );
    const reloaded = loader.reload();
    expect(reloaded.skills.has("dir-canonical")).toBe(true);
    expect(reloaded.skills.has("conflicting-id")).toBe(false);

    // Delete skill directory
    deleteSkillDir(rootDir, "deploy-helper");
    expect(loader.reload().skills.has("deploy-helper")).toBe(false);
  });

  it("blocks path traversal, symlinked-parent escapes, and protects SKILL.md from rename/delete", () => {
    saveRawSkillMd(rootDir, "safe-skill", "---\nname: Safe\n---\nBody\n");
    expect(() => readSkillHelperFile(rootDir, "safe-skill", "../outside.txt")).toThrow();
    expect(() => writeSkillHelperFile(rootDir, "safe-skill", "../../evil.txt", "nope")).toThrow();
    expect(() => renameSkillHelperPath(rootDir, "safe-skill", "SKILL.md", "OTHER.md")).toThrow();
    expect(() => deleteSkillHelperPath(rootDir, "safe-skill", "SKILL.md")).toThrow();

    // SECURITY: Creating a new file under a symlinked parent directory must also be blocked.
    const outsideDir = mkdtempSync(join(tmpdir(), "nango-outside-"));
    try {
      const linkDir = join(rootDir, "skills", "safe-skill", "linked");
      mkdirSync(join(rootDir, "skills", "safe-skill"), { recursive: true });
      let linked = false;
      try {
        symlinkSync(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");
        linked = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
      }
      if (linked) {
        expect(() =>
          writeSkillHelperFile(rootDir, "safe-skill", "linked/new-escape.txt", "nope"),
        ).toThrow(/escapes (skill )?directory/i);
      }
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("SkillToolProvider progressive disclosure", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "nango-skill-provider-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("inlines files for small skills, summarizes folders for large skills, and enforces binding", async () => {
    saveRawSkillMd(rootDir, "small-skill", "---\nname: Small\ndescription: Small skill\n---\nHi\n");
    writeSkillHelperFile(rootDir, "small-skill", "references/a.md", "Alpha");
    writeSkillHelperFile(rootDir, "small-skill", "scripts/run.sh", "echo 1");

    saveRawSkillMd(
      rootDir,
      "large-skill",
      "---\nname: Large\ndescription: Large skill\n---\nBig\n",
    );
    for (let i = 0; i < 25; i++) {
      writeSkillHelperFile(rootDir, "large-skill", `references/rule-${i}.md`, `Rule ${i}`);
    }

    saveRawSkillMd(
      rootDir,
      "secret-skill",
      "---\nname: Secret\ndescription: Unbound\n---\nSecret\n",
    );

    const loader = new WorkspaceManager(rootDir);

    const provider = new SkillToolProvider({
      rootDir,
      getSkills: () => loader.getSnapshot().skills,
    });

    const caps = {
      agentId: "agent-1",
      userId: "user-1",
      allowWrites: false,
      skills: ["small-skill", "large-skill"],
    };
    const promptBlocks = await provider.promptBlocks(caps);
    expect(promptBlocks[0]?.text).toContain("`small-skill`: Small skill");
    expect(promptBlocks[0]?.text).not.toContain("secret-skill");

    const tools = await provider.listTools(caps);
    expect(tools.map((t) => t.name)).toEqual(["read_skill", "read_skill_file"]);

    const ctx = makeExecCtx("agent-1", "user-1");

    // Small skill: files array is inlined
    const smallRes = (await provider.invoke("read_skill", { skill: "small-skill" }, ctx)) as {
      files?: string[];
      totalFiles: number;
    };
    expect(smallRes.totalFiles).toBe(2);
    expect(smallRes.files?.sort()).toEqual(["references/a.md", "scripts/run.sh"]);

    // Large skill (> 20 files): files array omitted, folders summary returned
    const largeRes = (await provider.invoke("read_skill", { skill: "large-skill" }, ctx)) as {
      files?: string[];
      totalFiles: number;
      folders: Array<{ folder: string; count: number }>;
    };
    expect(largeRes.totalFiles).toBe(25);
    expect(largeRes.files).toBeUndefined();
    expect(largeRes.folders).toEqual([{ folder: "references", count: 25 }]);

    // read_skill with folder & query filter replaces list_skill_files
    const listRes = (await provider.invoke(
      "read_skill",
      { skill: "large-skill", folder: "references", query: "rule-12" },
      ctx,
    )) as { matchedTotal: number; files: string[] };
    expect(listRes.matchedTotal).toBe(1);
    expect(listRes.files).toEqual(["references/rule-12.md"]);

    // read_skill_file reads text
    const fileRes = (await provider.invoke(
      "read_skill_file",
      { skill: "small-skill", path: "references/a.md" },
      ctx,
    )) as { content: string };
    expect(fileRes.content).toBe("Alpha");

    // Unbound skill rejected cleanly
    await expect(provider.invoke("read_skill", { skill: "secret-skill" }, ctx)).rejects.toThrow(
      /No skill named "secret-skill" is available/,
    );
  });
});

describe("Skill importer (local, GitHub, npx)", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "nango-skill-import-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("imports local folders, handles conflicts via staging, and writes provenance sidecar", () => {
    const loader = new WorkspaceManager(rootDir);
    const staged = stageLocalFiles([
      {
        path: "bundle/alpha/SKILL.md",
        content: "---\nname: Alpha Skill\nmetadata:\n  version: '1.0.0'\n---\nHello\n",
      },
      { path: "bundle/alpha/references/doc.md", content: "# Doc" },
      { path: "bundle/alpha/.git/HEAD", content: "ignored" },
    ]);
    expect(staged).toHaveLength(1);
    expect(staged[0]?.id).toBe("alpha-skill");

    const first = commitStagedSkills(rootDir, staged, loader.getSnapshot().skills, "ask");
    expect(first.imported).toEqual([{ id: "alpha-skill", name: "Alpha Skill", fileCount: 2 }]);

    const snap1 = loader.reload();
    expect(snap1.skills.get("alpha-skill")?.source?.type).toBe("local");
    expect(snap1.skills.get("alpha-skill")?.files).toEqual(["references/doc.md"]);

    // Second import triggers conflict with stagingId
    const second = commitStagedSkills(rootDir, staged, snap1.skills, "ask");
    expect(second.conflicts).toHaveLength(1);
    expect(second.stagingId).toBeDefined();

    // Resolve with rename -> alpha-skill-2 (both directory id and frontmatter name updated)
    const resolved = commitByStagingId(rootDir, second.stagingId!, snap1.skills, "rename");
    expect(resolved.imported[0]?.id).toBe("alpha-skill-2");
    expect(loader.reload().skills.get("alpha-skill-2")?.name).toBe("Alpha Skill-2");
  });

  it("parses and downloads skills from GitHub URLs without local git", async () => {
    expect(parseGitHubUrl("https://github.com/acme/skills/tree/main/skills/demo")).toEqual({
      owner: "acme",
      repo: "skills",
      branch: "main",
      subpath: "skills/demo",
    });

    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/git/trees/")) {
        return new Response(
          JSON.stringify({
            tree: [
              { path: "skills/demo/SKILL.md", type: "blob", size: 64 },
              { path: "skills/demo/references/tip.md", type: "blob", size: 12 },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("SKILL.md")) {
        return new Response("---\nname: Demo Skill\nversion: 2.0.0\n---\nBody\n", { status: 200 });
      }
      return new Response("Tip content", { status: 200 });
    }) as typeof fetch;

    const staged = await stageGitHubUrl(
      "https://github.com/acme/skills/tree/main/skills/demo",
      mockFetch,
    );
    expect(staged).toHaveLength(1);
    expect(staged[0]?.id).toBe("demo-skill");
    expect(staged[0]?.source.type).toBe("github");
    expect(staged[0]?.files.map((f) => f.path).sort()).toEqual(["SKILL.md", "references/tip.md"]);
  });

  it("validates npx skills add args and blocks shell metacharacters", () => {
    expect(
      parseNpxSkillsArgs("npx skills add vercel-labs/agent-skills --skill vercel-optimize"),
    ).toEqual(["vercel-labs/agent-skills", "--skill", "vercel-optimize"]);
    expect(() => parseNpxSkillsArgs("vercel-labs/agent-skills; rm -rf /")).toThrow();
  });

  it("stages MCP server skills with mcp source provenance", () => {
    const loader = new WorkspaceManager(rootDir);
    const staged = stageMcpSkillFiles("srv-1", "skill://ops-check/SKILL.md", [
      {
        path: "SKILL.md",
        content: Buffer.from("---\nname: Ops Check\nversion: 1.1.0\n---\nCheck services.\n"),
      },
      { path: "references/checklist.md", content: Buffer.from("- disk\n- cpu\n") },
    ]);
    const res = commitStagedSkills(rootDir, staged, loader.getSnapshot().skills, "ask");
    expect(res.imported).toEqual([{ id: "ops-check", name: "Ops Check", fileCount: 2 }]);
    const saved = loader.reload().skills.get("ops-check");
    expect(saved?.source?.type).toBe("mcp");
    expect(saved?.source?.origin).toBe("srv-1:skill://ops-check/SKILL.md");
    expect(saved?.files).toEqual(["references/checklist.md"]);
  });
});

describe("MCP ext/skills integrity verification", () => {
  it("verifies intact remote skill files and rejects tampered content", async () => {
    const skillMd = "---\nname: remote-ops\ndescription: Remote ops skill\n---\n\nCheck health.\n";
    const helperMd = "# Checklist\n- cpu\n";
    const sha256 = (s: string) =>
      `sha256:${createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex")}`;

    let tamperHelper = false;

    const mockFetch = (async (_input: string | URL, init?: RequestInit) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const rpc = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: Record<string, unknown>;
      };
      if (rpc.id === undefined) return new Response(null, { status: 202 });

      const jsonRpc = (result: unknown) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });

      if (rpc.method === "initialize") {
        return jsonRpc({
          protocolVersion: String(rpc.params?.protocolVersion ?? "2025-11-25"),
          capabilities: {
            resources: {},
            extensions: { "io.modelcontextprotocol/skills": {} },
          },
          serverInfo: { name: "skills-srv", version: "1.0.0" },
        });
      }
      if (rpc.method === "skills/list") {
        return jsonRpc({
          ttlMs: 60_000,
          cacheScope: "public",
          skills: [
            {
              uri: "skill://remote-ops/SKILL.md",
              frontmatter: { name: "remote-ops", description: "Remote ops skill" },
              resources: [
                {
                  uri: "skill://remote-ops/SKILL.md",
                  size: Buffer.byteLength(skillMd, "utf8"),
                  digest: sha256(skillMd),
                },
                {
                  uri: "skill://remote-ops/references/check.md",
                  size: Buffer.byteLength(helperMd, "utf8"),
                  digest: sha256(helperMd),
                },
              ],
            },
          ],
        });
      }
      if (rpc.method === "resources/read") {
        const uri = String(rpc.params?.uri ?? "");
        const text =
          uri === "skill://remote-ops/SKILL.md"
            ? skillMd
            : tamperHelper
              ? "# TAMPERED!\n"
              : helperMd;
        return jsonRpc({ contents: [{ uri, mimeType: "text/markdown", text }] });
      }
      return jsonRpc({});
    }) as typeof fetch;

    const hub = new McpHubToolProvider({
      getServers: () => [
        {
          id: "skills-srv",
          transport: "streamable-http",
          url: "https://skills.example.com/mcp",
          enabled: true,
        },
      ],
      fetchImpl: mockFetch,
    });

    try {
      const listing = await hub.listSkills("skills-srv", "user-1");
      expect(listing.supported).toBe(true);
      expect(listing.skills).toHaveLength(1);
      expect(listing.skills[0]?.name).toBe("remote-ops");

      const okFile = await hub.readSkillFile(
        "skills-srv",
        "skill://remote-ops/SKILL.md",
        "references/check.md",
        "user-1",
      );
      expect(okFile.ok).toBe(true);
      if (okFile.ok) {
        expect(okFile.verified).toBe(true);
        expect(okFile.content).toBe(helperMd);
      }

      const downloaded = await hub.downloadSkillFiles(
        "skills-srv",
        "skill://remote-ops/SKILL.md",
        "user-1",
      );
      expect(downloaded.files.map((f) => f.path).sort()).toEqual([
        "SKILL.md",
        "references/check.md",
      ]);

      // Tamper helper content: readSkillFile returns structured failure, downloadSkillFiles throws POLICY_DENIED.
      tamperHelper = true;
      const tampered = await hub.readSkillFile(
        "skills-srv",
        "skill://remote-ops/SKILL.md",
        "references/check.md",
        "user-1",
      );
      expect(tampered.ok).toBe(false);
      if (!tampered.ok) {
        expect(tampered.verified).toBe(false);
        expect(["size", "digest"]).toContain(tampered.reason);
      }

      await expect(
        hub.downloadSkillFiles("skills-srv", "skill://remote-ops/SKILL.md", "user-1"),
      ).rejects.toMatchObject({
        name: NangoError.name,
        code: "POLICY_DENIED",
      });
    } finally {
      await hub.closeAll();
    }
  });
});

describe("Built-in kb-maintainer skill & Skill Open Standard validation", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "nango-skill-std-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("seeds kb-maintainer on a new workspace without resurrecting it after deletion", () => {
    const manager = new WorkspaceManager(rootDir);
    const seeded = manager.getSnapshot().skills.get("kb-maintainer");
    expect(seeded).toBeDefined();
    expect(
      validateSkillStandard({
        id: seeded!.id,
        name: seeded!.name,
        description: seeded!.description,
        body: seeded!.body,
      }),
    ).toEqual([]);

    deleteSkillDir(rootDir, "kb-maintainer");
    const manager2 = new WorkspaceManager(rootDir);
    expect(manager2.getSnapshot().skills.get("kb-maintainer")).toBeUndefined();
  });

  it("validates Agent Skills open standard limits and rejects oversized metadata on save", () => {
    const longName = "a".repeat(SKILL_NAME_MAX_LENGTH + 1);
    const longDesc = "d".repeat(SKILL_DESCRIPTION_MAX_LENGTH + 1);
    const longBody = Array.from({ length: 505 }, (_, i) => `line ${i}`).join("\n");

    const issues = validateSkillStandard({
      id: "demo",
      name: longName,
      description: longDesc,
      body: longBody,
    });
    expect(issues.filter((i) => i.level === "error").map((i) => i.field)).toEqual([
      "name",
      "description",
    ]);
    expect(issues.filter((i) => i.level === "warning").map((i) => i.field)).toEqual([
      "name",
      "body",
    ]);

    expect(() =>
      saveRawSkillMd(rootDir, "too-long", `---\nname: too-long\ndescription: ${longDesc}\n---\nHi`),
    ).toThrow();

    // Existing oversized skill on disk still loads (warnings surfaced in editor, not dropped),
    // while dot-prefixed staging directories are ignored.
    mkdirSync(join(rootDir, "skills", "legacy-long"), { recursive: true });
    writeFileSync(
      join(rootDir, "skills", "legacy-long", "SKILL.md"),
      `---\nname: ${longName}\ndescription: ${longDesc}\n---\nBody\n`,
      "utf8",
    );
    mkdirSync(join(rootDir, "skills", ".staging-123"), { recursive: true });
    writeFileSync(
      join(rootDir, "skills", ".staging-123", "SKILL.md"),
      "---\nname: staging\n---\nTmp\n",
      "utf8",
    );
    const snap = new WorkspaceManager(rootDir).getSnapshot();
    expect(snap.skills.has("legacy-long")).toBe(true);
    expect(snap.skills.has(".staging-123")).toBe(false);
  });
});
