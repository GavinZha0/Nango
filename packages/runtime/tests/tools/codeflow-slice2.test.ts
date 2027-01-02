import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LocalCodeflowStore } from "@nango/domain-codeflow";
import { ParquetSlotCache } from "@nango/domain-datasource";
import { LocalFsToolProvider } from "@nango/domain-local-fs";
import type { ISandboxAdapter } from "@nango/domain-sandbox";
import { NangoKernel } from "@nango/kernel";
import type { DataSourceConfig, ToolExecContext, ToolOutcome } from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import { LocalArtifactStore } from "../../src/artifacts/store.js";
import { CodeflowToolProvider } from "../../src/tools/codeflow.js";

const cleanups: Array<() => void | Promise<void>> = [];

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "nango-cf-s2-"));
  const dataDir = join(root, "data");
  const spaceDir = join(root, "space");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(spaceDir, { recursive: true });

  const dbPath = join(root, "metrics.db");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE sales (id INTEGER PRIMARY KEY, region TEXT, amount REAL);");
  db.prepare("INSERT INTO sales (id, region, amount) VALUES (1, 'US', 100), (2, 'EU', 250)").run();
  db.close();

  const kernel = new NangoKernel({ dataDir });
  const parquetCache = new ParquetSlotCache(dataDir);
  const codeflows = new LocalCodeflowStore(spaceDir);
  const artifacts = new LocalArtifactStore({ spaceDir, store: kernel.store, blobs: kernel.blobs });
  const localFs = new LocalFsToolProvider({ defaultRoot: spaceDir });

  const dataSources = new Map<string, DataSourceConfig>([
    [
      "metrics_db",
      {
        id: "metrics_db",
        name: "metrics_db",
        description: "SQLite metrics",
        enabled: true,
        kind: "database",
        provider: "sqlite",
        database: dbPath,
        ssl: false,
        readOnly: true,
        tableAllowlist: [],
        tableDenylist: [],
        maxRows: 500_000,
        timeoutSec: 30,
      },
    ],
  ]);

  const session = kernel.createSession({ userId: "u_alice", activeAgentId: "general" });
  const task = kernel.store.createTask({
    sessionId: session.id,
    agentId: "general",
    executorKind: "builtin",
    strategy: "react",
    title: "Codeflow S2",
    goal: "Author codeflow",
  });
  const run = kernel.store.createRun({
    taskId: task.id,
    executorKind: "builtin",
    agentId: "general",
  });
  const ctx: ToolExecContext = {
    sessionId: session.id,
    userId: "u_alice",
    taskId: task.id,
    runId: run.id,
    agentId: "general",
    workingDir: null,
    unattended: false,
    signal: new AbortController().signal,
  };

  const noopSandbox: ISandboxAdapter = {
    mode: "wasm",
    isAvailable: () => true,
    async run() {
      return { stdout: "", stderr: "", exitCode: 0, durationMs: 1, truncated: false };
    },
  };

  const provider = new CodeflowToolProvider({
    store: kernel.store,
    blobs: kernel.blobs,
    codeflows,
    parquetCache,
    getDataSources: () => dataSources,
    resolveSharedCredential: () => null,
    getSandboxAdapter: () => noopSandbox,
    emitEvent: () => {},
  });

  cleanups.push(async () => {
    await kernel.shutdown();
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Ignore Windows temp handle lag.
    }
  });

  return { kernel, spaceDir, codeflows, artifacts, localFs, provider, session, ctx };
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("Codeflow Slice 2: store history, write protection, authoring loop, and Artifact snapshot", () => {
  it("stamps daemon version, prunes history to 10 versions, detects baseHash conflict, and blocks generic writes to codeflows/", async () => {
    const { codeflows, localFs, ctx } = makeFixture();
    const makeCode = (n: number) =>
      `export const meta = { title: "Flow", version: 999 };\nexport async function run() { return { n: ${n} }; }\n`;

    // First publish stamps v1 regardless of draft version 999
    const p1 = await codeflows.publish({ code: makeCode(1), group: "finance", slug: "rev" });
    expect(p1.created).toBe(true);
    expect(p1.codeflow.version).toBe(1);

    // Conflict detection when baseHash is stale
    const p2 = await codeflows.publish({ code: makeCode(2), group: "finance", slug: "rev" });
    expect(p2.codeflow.version).toBe(2);
    await expect(
      codeflows.publish({
        code: makeCode(3),
        group: "finance",
        slug: "rev",
        baseHash: p1.codeflow.contentHash,
      }),
    ).rejects.toThrow(/changed on disk/i);

    // Publish up to v13 -> history keeps only the 10 most recent previous versions (v3..v12)
    for (let i = 3; i <= 13; i++) {
      await codeflows.publish({ code: makeCode(i), group: "finance", slug: "rev", force: true });
    }
    const versions = codeflows.listVersions("finance", "rev");
    expect(versions).toHaveLength(10);
    expect(versions[0]!.version).toBe(12);
    expect(versions[9]!.version).toBe(3);

    // Restore v5 creates v14 without rewriting history
    const restored = await codeflows.restoreVersion("finance", "rev", 5);
    expect(restored.version).toBe(14);
    const detail = await codeflows.get("finance", "rev");
    expect(detail?.code).toContain("return { n: 5 }");

    // Generic file tools cannot write into codeflows/
    await expect(
      localFs.invoke(
        "write_file",
        { path: "codeflows/finance/hack.codeflow.js", content: "bad" },
        ctx,
      ),
    ).rejects.toThrow(/codeflows\//i);
  });

  it("supports create -> run(error) -> patch -> run(ok) self-repair and unwraps result blocks when saving as Artifact", async () => {
    const { provider, artifacts, session, ctx } = makeFixture();
    const brokenCode = `
export const meta = {
  title: "Sales Breakdown",
  inputs: { region: { type: "string", label: "Region", default: "US" } },
};
export async function run(inputs, nango) {
  const rows = await nango.sql("metrics_db", "SELECT id, amount FROM missing_table WHERE region = :region", { region: inputs.region });
  return { count: rows.rowCount, rows };
}
`;

    // 1. Create draft
    const created = (await provider.invoke(
      "create_codeflow",
      { title: "Sales Breakdown", code: brokenCode },
      ctx,
    )) as ToolOutcome;
    expect(created.ok).toBe(true);
    const draftId = (created as { ok: true; data: { draftId: string } }).data.draftId;

    // 2. Saving as Artifact before running fails cleanly
    expect(() =>
      artifacts.saveFromCanvas({
        sessionId: session.id,
        userId: "u_alice",
        itemId: draftId,
        revision: 1,
      }),
    ).toThrow(/Run the codeflow first/i);

    // 3. First run fails on missing_table
    const failedRun = (await provider.invoke("run_codeflow", { draftId }, ctx)) as ToolOutcome;
    expect(failedRun.ok).toBe(false);

    // 4. Patch fixes table name -> second run succeeds and updates Canvas card
    const patched = (await provider.invoke(
      "patch_codeflow",
      { draftId, edits: [{ find: "FROM missing_table", replace: "FROM sales" }] },
      ctx,
    )) as ToolOutcome;
    expect(patched.ok).toBe(true);

    const okRun = (await provider.invoke("run_codeflow", { draftId }, ctx)) as ToolOutcome;
    expect(okRun.ok).toBe(true);
    const runData = (okRun as { ok: true; data: { revision: number; summary: { status: string } } })
      .data;
    expect(runData.summary.status).toBe("completed");

    // 5. Save result as Artifact unwraps rendered result blocks (not draft code)
    const savedArt = artifacts.saveFromCanvas({
      sessionId: session.id,
      userId: "u_alice",
      itemId: draftId,
      revision: runData.revision,
      folder: "reports",
    });
    const artDetail = artifacts.get(savedArt.artifact.id);
    expect(artDetail?.snapshot.blocks.some((b) => b.kind === "table")).toBe(true);
    expect(artDetail?.snapshot.blocks.some((b) => b.kind === "codeflow")).toBe(false);
  });
});
