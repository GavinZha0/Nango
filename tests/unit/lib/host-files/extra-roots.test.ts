import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockConfig: Record<string, string> = {};
vi.mock("@/lib/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config")>();
  return {
    ...actual,
    getConfig: (key: string, defaultValue: string) =>
      key in mockConfig ? mockConfig[key]! : defaultValue,
    getConfigNumber: (key: string, defaultValue: number) => {
      const raw = mockConfig[key];
      if (raw === undefined) return defaultValue;
      const n = Number(raw);
      return Number.isFinite(n) ? n : defaultValue;
    },
    getConfigBoolean: (key: string, defaultValue: boolean) => {
      const raw = mockConfig[key];
      if (raw === undefined) return defaultValue;
      return raw === "true" || raw === "1";
    },
  };
});

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  HOST_FILE_EXTRA_ROOTS_KEY,
  defaultLabelForPath,
  parseExtraRoots,
  validateExtraRootsJson,
} from "@/lib/host-files/extra-roots";
import {
  resolveAcrossRoots,
  resolveCreateAcrossRoots,
  validateExtraRootsServer,
} from "@/lib/host-files/jail.server";
import { buildHostFilesPromptBlock } from "@/lib/host-files/prompt-block.server";
import {
  buildCreateFolderTool,
  buildDeleteFileTool,
  buildEditFileTool,
  buildFindFilesTool,
  buildGrepFilesTool,
  buildMoveFileTool,
  buildReadFileTool,
  buildWriteFileTool,
} from "@/lib/host-files/runtime-tools";
import { validateLocalShellCwd } from "@/lib/local-shell/command-guard.server";

let sandbox: string;
let primaryRoot: string;
let rwExtra: string;
let roExtra: string;
let outsideDir: string;

beforeEach(async () => {
  for (const k of Object.keys(mockConfig)) delete mockConfig[k];
  sandbox = await realpath(await mkdtemp(path.join(tmpdir(), "nango-multiroot-")));
  primaryRoot = path.join(sandbox, "primary");
  rwExtra = path.join(sandbox, "project-rw");
  roExtra = path.join(sandbox, "notes-ro");
  outsideDir = path.join(sandbox, "outside");
  await Promise.all([
    mkdir(primaryRoot, { recursive: true }),
    mkdir(rwExtra, { recursive: true }),
    mkdir(roExtra, { recursive: true }),
    mkdir(outsideDir, { recursive: true }),
  ]);
  mockConfig["host.file.root"] = primaryRoot;
  mockConfig[HOST_FILE_EXTRA_ROOTS_KEY] = JSON.stringify([
    { path: rwExtra, access: "rw", label: "project-rw" },
    { path: roExtra, access: "ro", label: "notes-ro" },
  ]);
});

afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

describe("extra-roots schema & validation", () => {
  it("parses valid entries and drops malformed or duplicate items", () => {
    const parsed = parseExtraRoots(
      JSON.stringify([
        { path: "D:/Projects/app/", access: "rw", label: "app" },
        { path: "d:\\projects\\app", access: "ro" }, // duplicate on win-style drive
        { path: "/Users/alice/notes", access: "ro" },
        { path: "relative/path", access: "rw" }, // invalid: relative
        { path: "/", access: "ro" }, // invalid: fs root
        { path: "C:\\", access: "ro" }, // invalid: fs root
      ]),
    );
    expect(parsed).toEqual([
      { path: "D:/Projects/app", access: "rw", label: "app" },
      { path: "/Users/alice/notes", access: "ro" },
    ]);
  });

  it("validates JSON strictly on admin writes", () => {
    expect(validateExtraRootsJson("[]")).toEqual({
      ok: true,
      roots: [],
      canonicalJson: "[]",
    });
    expect(validateExtraRootsJson("not json").ok).toBe(false);
    expect(validateExtraRootsJson("{}").ok).toBe(false);
    expect(
      validateExtraRootsJson(JSON.stringify([{ path: "rel/dir", access: "ro" }])).ok,
    ).toBe(false);
    expect(
      validateExtraRootsJson(JSON.stringify([{ path: "C:/", access: "ro" }])).ok,
    ).toBe(false);
    expect(
      validateExtraRootsJson(JSON.stringify([{ path: "/opt/docs", access: "admin" }])).ok,
    ).toBe(false);
  });

  it("derives clean default labels from paths", () => {
    expect(defaultLabelForPath("D:\\AI\\nango\\")).toBe("nango");
    expect(defaultLabelForPath("/Users/alice/Obsidian")).toBe("Obsidian");
  });

  it("blocks extra roots overlapping Nango desktop userData directory", async () => {
    const fakeUserData = path.join(sandbox, "appdata", "nango");
    const subInside = path.join(fakeUserData, "pgdata");
    const parentOfUserData = path.join(sandbox, "appdata");
    await mkdir(subInside, { recursive: true });

    const insideRes = await validateExtraRootsServer(
      JSON.stringify([{ path: subInside, access: "ro" }]),
      { desktopUserDataDir: fakeUserData },
    );
    expect(insideRes.ok).toBe(false);

    const parentRes = await validateExtraRootsServer(
      JSON.stringify([{ path: parentOfUserData, access: "ro" }]),
      { desktopUserDataDir: fakeUserData },
    );
    expect(parentRes.ok).toBe(false);

    const safeRes = await validateExtraRootsServer(
      JSON.stringify([{ path: rwExtra, access: "rw" }]),
      { desktopUserDataDir: fakeUserData },
    );
    expect(safeRes.ok).toBe(true);
  });
});

describe("resolveAcrossRoots — multi-workspace jail", () => {
  it("resolves relative paths to primary root and absolute paths to extra roots", async () => {
    await writeFile(path.join(primaryRoot, "main.md"), "primary");
    await writeFile(path.join(rwExtra, "code.ts"), "export const x = 1;");
    await writeFile(path.join(roExtra, "daily.md"), "# Today");

    const rel = await resolveAcrossRoots("main.md", "read");
    expect(rel.ok).toBe(true);
    if (rel.ok) {
      expect(rel.relPath).toBe("main.md");
      expect(rel.absPath).toBe(path.join(primaryRoot, "main.md"));
    }

    const absRw = await resolveAcrossRoots(path.join(rwExtra, "code.ts"), "write");
    expect(absRw.ok).toBe(true);
    if (absRw.ok) {
      expect(absRw.absPath).toBe(path.join(rwExtra, "code.ts"));
      expect(absRw.relPath).toBe(path.join(rwExtra, "code.ts").split(path.sep).join("/"));
      expect(absRw.isRootSelf).toBe(false);
    }

    const absRoRead = await resolveAcrossRoots(path.join(roExtra, "daily.md"), "read");
    expect(absRoRead.ok).toBe(true);

    const absRoWrite = await resolveAcrossRoots(path.join(roExtra, "daily.md"), "write");
    expect(absRoWrite.ok).toBe(false);
    if (!absRoWrite.ok) {
      expect(absRoWrite.error).toBe("READ_ONLY_MOUNT");
    }

    const roMkdir = await resolveCreateAcrossRoots(path.join(roExtra, "new-dir"));
    expect(roMkdir.ok).toBe(false);
    if (!roMkdir.ok) {
      expect(roMkdir.error).toBe("READ_ONLY_MOUNT");
    }
  });

  it("applies deepest-prefix precedence when a read-only root is nested inside a read-write root", async () => {
    const nestedRo = path.join(rwExtra, "frozen");
    await mkdir(nestedRo, { recursive: true });
    await writeFile(path.join(nestedRo, "spec.md"), "locked");

    const writeNested = await resolveAcrossRoots(path.join(nestedRo, "spec.md"), "write", {
      primaryRoot,
      extraRoots: [
        { path: rwExtra, access: "rw" },
        { path: nestedRo, access: "ro", label: "frozen" },
      ],
    });
    expect(writeNested.ok).toBe(false);
    if (!writeNested.ok) {
      expect(writeNested.error).toBe("READ_ONLY_MOUNT");
    }
  });

  it("rejects explicit absolute paths outside all authorized workspaces", async () => {
    await writeFile(path.join(outsideDir, "secret.txt"), "nope");
    const res = await resolveAcrossRoots(path.join(outsideDir, "secret.txt"), "read");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toBe("PATH_ESCAPE");
    }
  });

  it("refuses symlinks inside or pointing into extra workspaces", async () => {
    const targetOutside = path.join(outsideDir, "leak.txt");
    await writeFile(targetOutside, "secret");
    const linkInsideExtra = path.join(rwExtra, "escape-link.txt");
    try {
      await symlink(targetOutside, linkInsideExtra);
    } catch (e) {
      if ((e as { code?: string }).code === "EPERM") return;
      throw e;
    }

    const res = await resolveAcrossRoots(linkInsideExtra, "read");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toBe("PATH_ESCAPE");
    }
  });
});

describe("host-file runtime tools with extra workspaces", () => {
  it("supports read, write, edit, find, grep, and enforces RO and root protection", async () => {
    await mkdir(path.join(rwExtra, "src"), { recursive: true });
    await writeFile(path.join(rwExtra, "src", "app.ts"), "export const answer = 41;\n");
    await writeFile(path.join(roExtra, "note.md"), "Read only note\n");

    const readTool = buildReadFileTool();
    const writeTool = buildWriteFileTool();
    const editTool = buildEditFileTool();
    const findTool = buildFindFilesTool();
    const grepTool = buildGrepFilesTool();
    const createFolderTool = buildCreateFolderTool();
    const moveTool = buildMoveFileTool();
    const deleteTool = buildDeleteFileTool();

    // find_files inside extra root returns paths that round-trip straight into read_file
    const found = (await findTool.execute!({
      path: rwExtra,
      pattern: "**/*.ts",
    })) as { ok: true; files: Array<{ path: string }> };
    expect(found.ok).toBe(true);
    expect(found.files).toHaveLength(1);
    const foundPath = found.files[0]!.path;

    const readRes = (await readTool.execute!({ path: foundPath })) as {
      ok: true;
      kind: string;
      content: string;
    };
    expect(readRes.ok).toBe(true);
    expect(readRes.content).toContain("answer = 41");

    // edit_file inside rw extra root succeeds
    const editRes = (await editTool.execute!({
      path: foundPath,
      old_string: "41",
      new_string: "42",
    })) as { ok: true };
    expect(editRes.ok).toBe(true);

    // grep_files inside rw extra root sees updated content
    const grepRes = (await grepTool.execute!({
      path: rwExtra,
      query: "answer = 42",
    })) as { ok: true; matches: Array<{ path: string }> };
    expect(grepRes.ok).toBe(true);
    expect(grepRes.matches).toHaveLength(1);

    // create_folder + write_file inside rw extra root succeeds
    const mkRes = (await createFolderTool.execute!({
      path: path.join(rwExtra, "docs"),
    })) as { ok: true };
    expect(mkRes.ok).toBe(true);

    const wrRes = (await writeTool.execute!({
      path: path.join(rwExtra, "docs", "readme.md"),
      content: "hello",
    })) as { ok: true };
    expect(wrRes.ok).toBe(true);

    // Writes to ro extra root are refused with READ_ONLY_MOUNT
    const roWrite = (await writeTool.execute!({
      path: path.join(roExtra, "note.md"),
      content: "hacked",
    })) as { ok: false; error: string };
    expect(roWrite.ok).toBe(false);
    expect(roWrite.error).toBe("READ_ONLY_MOUNT");

    // Deleting or moving an extra root directory itself is refused
    const delRoot = (await deleteTool.execute!({ path: rwExtra })) as {
      ok: false;
      error: string;
    };
    expect(delRoot.ok).toBe(false);
    expect(delRoot.error).toBe("INVALID_PATH");

    const moveRoot = (await moveTool.execute!({
      source_path: rwExtra,
      destination_path: path.join(rwExtra, "sub"),
    })) as { ok: false; error: string };
    expect(moveRoot.ok).toBe(false);
    expect(moveRoot.error).toBe("INVALID_PATH");
  });
});

describe("prompt block & local-shell cwd alignment", () => {
  it("emits empty prompt block when extra_roots is empty, and structured block when configured", () => {
    const block = buildHostFilesPromptBlock();
    expect(block).toContain("## Host File Workspaces");
    expect(block).toContain(primaryRoot);
    expect(block).toContain(`${rwExtra}\` [read-write] — project-rw`);
    expect(block).toContain(`${roExtra}\` [read-only] — notes-ro`);

    mockConfig[HOST_FILE_EXTRA_ROOTS_KEY] = "[]";
    expect(buildHostFilesPromptBlock()).toBe("");
  });

  it("allows extra roots as local-shell cwd even when allow_any_cwd is false", async () => {
    const allowed = await validateLocalShellCwd(rwExtra, {
      hostFileRoot: primaryRoot,
      allowAnyCwd: false,
    });
    expect(allowed.ok).toBe(true);

    const denied = await validateLocalShellCwd(outsideDir, {
      hostFileRoot: primaryRoot,
      allowAnyCwd: false,
    });
    expect(denied.ok).toBe(false);
  });
});
