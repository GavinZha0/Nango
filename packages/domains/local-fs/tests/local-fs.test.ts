import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalFsToolProvider } from "../src/index.js";
import { findFilesByGlob, grepFilesContent } from "../src/search.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-localfs-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeCtx(workingDir: string) {
  return {
    sessionId: "ses_1",
    userId: "alice",
    taskId: "tsk_1",
    runId: "run_1",
    agentId: "worker",
    workingDir,
    unattended: false,
    signal: new AbortController().signal,
  };
}

describe("LocalFsToolProvider (T1a + T2)", () => {
  it("supports numbered read_file, atomic edit_file, recursive list_dir, find_files, grep_files, and full run_cmd output", async () => {
    const root = makeTemp();
    mkdirSync(join(root, "src", "nested"), { recursive: true });
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(root, ".git"), { recursive: true });

    writeFileSync(
      join(root, "src", "app.ts"),
      "const a = 1;\nconst b = 2;\nconst c = 1;\n",
      "utf8",
    );
    writeFileSync(join(root, "src", "nested", "util.md"), "# Heading\nHello World\n", "utf8");
    writeFileSync(join(root, "src", "binary.bin"), Buffer.from([0x68, 0x69, 0x00, 0x77]));
    writeFileSync(join(root, "node_modules", "pkg", "ignored.ts"), "const a = 1;\n", "utf8");
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    const provider = new LocalFsToolProvider({
      defaultRoot: root,
      getShellConfig: () => ({ enabled: true, timeoutSec: 30, defaultShell: "auto" }),
    });
    const ctx = makeCtx(root);

    // 1. read_file defaults to 1-based numbered lines; lineNumbers=false returns raw text.
    const numbered = (await provider.invoke("read_file", { path: "src/app.ts" }, ctx)) as {
      content: string;
    };
    expect(numbered.content).toContain("   1\tconst a = 1;");
    expect(numbered.content).toContain("   2\tconst b = 2;");

    const raw = (await provider.invoke(
      "read_file",
      { path: "src/app.ts", lineNumbers: false },
      ctx,
    )) as { content: string };
    expect(raw.content).toBe("const a = 1;\nconst b = 2;\nconst c = 1;\n");

    // 2. edit_file: rejects non-unique match unless replaceAll=true; performs atomic single & multi edits.
    await expect(
      provider.invoke("edit_file", { path: "src/app.ts", oldText: "= 1;", newText: "= 99;" }, ctx),
    ).rejects.toThrow(/matched 2 times/i);

    const editedOne = (await provider.invoke(
      "edit_file",
      { path: "src/app.ts", oldText: "const b = 2;", newText: "const b = 42;" },
      ctx,
    )) as { replacements: number; snippet: string };
    expect(editedOne.replacements).toBe(1);
    expect(editedOne.snippet).toContain("const b = 42;");

    const editedAll = (await provider.invoke(
      "edit_file",
      { path: "src/app.ts", oldText: "= 1;", newText: "= 10;", replaceAll: true },
      ctx,
    )) as { replacements: number };
    expect(editedAll.replacements).toBe(2);
    expect(readFileSync(join(root, "src", "app.ts"), "utf8")).toBe(
      "const a = 10;\nconst b = 42;\nconst c = 10;\n",
    );

    // 3. list_dir: recursive depth skips node_modules and .git, includes size & mtime.
    const listed = (await provider.invoke("list_dir", { depth: 3 }, ctx)) as {
      entries: Array<{ path: string; type: string; size: number; mtime: string }>;
    };
    const listedPaths = listed.entries.map((e) => e.path);
    expect(listedPaths).toContain("src/app.ts");
    expect(listedPaths).toContain("src/nested/util.md");
    expect(listedPaths.some((p) => p.includes("node_modules") || p.includes(".git"))).toBe(false);

    // 4. find_files: glob matching sorted by path, ignores node_modules.
    const found = (await provider.invoke("find_files", { pattern: "**/*.ts" }, ctx)) as {
      files: Array<{ path: string }>;
      total: number;
    };
    expect(found.total).toBe(1);
    expect(found.files.map((f) => f.path)).toEqual(["src/app.ts"]);

    // 5. grep_files: regex + ignoreCase + glob, skips binary files and node_modules.
    const grepped = (await provider.invoke(
      "grep_files",
      { pattern: "hello\\s+world", ignoreCase: true, glob: "**/*.md" },
      ctx,
    )) as { matches: Array<{ path: string; line: number; text: string }>; total: number };
    expect(grepped.total).toBe(1);
    expect(grepped.matches[0]).toMatchObject({
      path: "src/nested/util.md",
      line: 2,
      text: "Hello World",
    });

    // 6. run_cmd: returns full output > 16,000 chars (no premature head truncation) plus durationMs.
    const cmdRes = (await provider.invoke(
      "run_cmd",
      { command: "node -e \"process.stdout.write('X'.repeat(25000) + 'TAIL_MARKER')\"" },
      ctx,
    )) as { exitCode: number; stdout: string; durationMs: number };
    expect(cmdRes.exitCode).toBe(0);
    expect(cmdRes.stdout.length).toBeGreaterThan(25_000);
    expect(cmdRes.stdout.endsWith("TAIL_MARKER")).toBe(true);
    expect(cmdRes.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("enforces regex length and file scan budgets on search tools and preserves file mode on edit/write", async () => {
    const root = makeTemp();
    for (let i = 0; i < 6; i++) {
      writeFileSync(join(root, `file-${i}.txt`), `needle line ${i}\n`, "utf8");
    }

    const provider = new LocalFsToolProvider({ defaultRoot: root });
    const ctx = makeCtx(root);

    // Regex > 500 chars is rejected.
    await expect(provider.invoke("grep_files", { pattern: "a".repeat(501) }, ctx)).rejects.toThrow(
      /exceeds maximum of 500/i,
    );

    // File scan cap stops early and returns truncated + hint.
    const foundCapped = findFilesByGlob({
      root,
      pattern: "**/*.txt",
      limit: 100,
      maxFiles: 3,
      isAllowed: () => true,
    });
    expect(foundCapped.truncated).toBe(true);
    expect(foundCapped.hint).toMatch(/Narrow 'path'/i);
    expect(foundCapped.files.length).toBeLessThanOrEqual(3);

    const grepCapped = grepFilesContent({
      root,
      pattern: "needle",
      limit: 100,
      maxFiles: 2,
      isAllowed: () => true,
      readText: (p) => readFileSync(p, "utf8"),
    });
    expect(grepCapped.truncated).toBe(true);
    expect(grepCapped.hint).toMatch(/Narrow 'path'/i);
    expect(grepCapped.matches.length).toBeLessThanOrEqual(2);

    // edit_file / write_file preserve existing file permissions (checked on POSIX).
    const scriptPath = join(root, "run.sh");
    writeFileSync(scriptPath, "#!/bin/sh\necho old\n", "utf8");
    if (process.platform !== "win32") {
      chmodSync(scriptPath, 0o755);
    }
    await provider.invoke(
      "edit_file",
      { path: "run.sh", oldText: "echo old", newText: "echo new" },
      ctx,
    );
    expect(readFileSync(scriptPath, "utf8")).toContain("echo new");
    if (process.platform !== "win32") {
      expect(statSync(scriptPath).mode & 0o777).toBe(0o755);
    }
  });
});
