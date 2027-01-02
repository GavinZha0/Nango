import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CodeflowExecutor, LocalCodeflowStore, runCodeflowPipeline } from "@nango/domain-codeflow";
import { ParquetSlotCache } from "@nango/domain-datasource";
import { LocalFsToolProvider } from "@nango/domain-local-fs";
import type { ISandboxAdapter } from "@nango/domain-sandbox";
import { NangoKernel } from "@nango/kernel";
import {
  isNangoError,
  type CodeflowBlockPayload,
  type DataSourceConfig,
  type ToolExecContext,
  type ToolOutcome,
} from "@nango/shared";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { LocalArtifactStore } from "../../src/artifacts/store.js";
import { registerCodeflowRoutes } from "../../src/gateway/routes/codeflows.js";
import type { GatewayRouteContext } from "../../src/gateway/server.js";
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

  return {
    kernel,
    spaceDir,
    codeflows,
    artifacts,
    localFs,
    provider,
    session,
    ctx,
    parquetCache,
    dataSources,
    noopSandbox,
  };
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("Codeflow Slice 2: store history, write protection, authoring loop, and Artifact snapshot", () => {
  it("stamps daemon version, prunes history to 10 versions, detects baseHash conflict, and blocks generic writes to codeflows/", async () => {
    const { codeflows, localFs, ctx } = makeFixture();
    const makeCode = (n: number) =>
      `export const meta = { title: "Flow", description: "Format {a} & {b}", version: 999 };\nexport async function run() { return { n: ${n} }; }\n`;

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

  it("executes a scheduled codeflow by targetId via CodeflowExecutor and saves blocks as an Artifact", async () => {
    const { kernel, codeflows, artifacts, parquetCache, dataSources, noopSandbox, session } =
      makeFixture();
    await codeflows.publish({
      group: "daily",
      slug: "sales-total",
      code: `export const meta = { title: "Daily Sales" };
export async function run(_, nango) {
  const rows = await nango.sql("metrics_db", "SELECT SUM(amount) AS total FROM sales");
  return { total: rows.rows[0].total, rows };
}`,
    });

    kernel.registerExecutor(
      new CodeflowExecutor({
        getDataSources: () => dataSources,
        resolveSharedCredential: () => null,
        parquetCache,
        blobs: kernel.blobs,
        getSandboxAdapter: () => noopSandbox,
        resolvePublishedCode: async (ref) => {
          const d = await codeflows.findBySlug(ref);
          return d ? { code: d.code, title: d.title, slug: d.slug } : null;
        },
      }),
    );
    kernel.boot();

    const task = kernel.submitTask({
      sessionId: session.id,
      agentId: "codeflow",
      strategy: "codeflow",
      title: "[Schedule] Daily Sales",
      goal: "Run codeflow daily/sales-total",
      input: { targetType: "codeflow", targetId: "daily/sales-total" },
      unattended: true,
    });

    for (let i = 0; i < 60; i++) {
      const st = kernel.store.getTask(task.id)?.status;
      if (st && ["completed", "failed", "cancelled"].includes(st)) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(kernel.store.getTask(task.id)?.status).toBe("completed");

    const saved = artifacts.saveFromBlocks({
      userId: "u_alice",
      title: "Daily Sales Snapshot",
      folder: "daily",
      blocks: [{ kind: "markdown", payload: { markdown: "Total: 350" } }],
      runId: "cfrun_1",
    });
    expect(saved.created).toBe(true);
    expect(artifacts.get(saved.artifact.id)?.snapshot.title).toBe("Daily Sales Snapshot");
  });

  it("serves /api/codeflows/* routes: draft run persistence, publish, save-artifact cache, and restore", async () => {
    const {
      kernel,
      codeflows,
      artifacts,
      provider,
      session,
      ctx,
      parquetCache,
      dataSources,
      noopSandbox,
    } = makeFixture();
    const app = new Hono();
    app.onError((err, c) => {
      if (isNangoError(err)) {
        const status = err.code === "NOT_FOUND" ? 404 : err.code === "POLICY_DENIED" ? 403 : 400;
        return c.json({ error: err.message, code: err.code }, status);
      }
      return c.json({ error: String(err) }, 500);
    });
    let runSeq = 0;
    const runCodeflowDirect: NonNullable<GatewayRouteContext["runCodeflowDirect"]> = async (
      opts,
    ) => {
      const out = await runCodeflowPipeline({
        code: opts.code,
        titleOverride: opts.title,
        inputs: opts.inputs,
        bridges: {
          runId: `cfrun_http_${++runSeq}`,
          userId: opts.userId,
          dataSources,
          resolveSharedCredential: () => null,
          parquetCache,
          blobs: kernel.blobs,
          getSandboxAdapter: () => noopSandbox,
        },
        runtime: { signal: opts.signal },
      });
      return out.result;
    };
    registerCodeflowRoutes(app, {
      kernel,
      codeflows,
      artifacts,
      getRequestUserId: () => "u_alice",
      runCodeflowDirect,
    } as unknown as GatewayRouteContext);

    // 1. Create a draft on the session canvas
    const created = (await provider.invoke(
      "create_codeflow",
      {
        title: "API Sales",
        code: `export const meta = { title: "API Sales", inputs: { region: { type: "string", label: "Region", default: "US" } } };
export async function run(inputs, nango) {
  const rows = await nango.sql("metrics_db", "SELECT id, amount FROM sales WHERE region = :region", { region: inputs.region });
  return { count: rows.rowCount, rows };
}`,
      },
      ctx,
    )) as { ok: true; data: { draftId: string } };
    const draftId = created.data.draftId;

    // 2. POST /api/codeflows/run on draft executes and persists canvas.upsert (revision 2)
    const draftRunRes = await app.request("/api/codeflows/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: session.id,
        itemId: draftId,
        revision: 1,
        inputs: { region: "EU" },
      }),
    });
    expect(draftRunRes.status).toBe(200);
    const latestCanvas = kernel.store.history.getSessionCanvasItem(session.id, draftId);
    expect(latestCanvas?.revision).toBe(2);
    const persistedPayload = latestCanvas?.blocks[0]?.payload as CodeflowBlockPayload;
    expect(persistedPayload.status).toBe("completed");
    expect(persistedPayload.inputs).toEqual({ region: "EU" });

    // 3. POST /api/codeflows/publish publishes v1 from server-side draft
    const pub1 = await app.request("/api/codeflows/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: session.id,
        itemId: draftId,
        revision: 2,
        group: "sales",
        slug: "api-sales",
      }),
    });
    expect(pub1.status).toBe(201);

    // 4. Run published flow -> save-artifact succeeds for cached runId and rejects unknown runId
    const pubRunRes = await app.request("/api/codeflows/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ group: "sales", slug: "api-sales" }),
    });
    expect(pubRunRes.status).toBe(200);
    const pubRun = (await pubRunRes.json()) as { runId: string };

    const badSave = await app.request("/api/codeflows/sales/api-sales/save-artifact", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: "cfrun_unknown" }),
    });
    expect(badSave.status).toBe(404);

    const okSave = await app.request("/api/codeflows/sales/api-sales/save-artifact", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: pubRun.runId }),
    });
    expect(okSave.status).toBe(201);

    // 5. Publish v2 and restore v1 -> v3
    await codeflows.publish({
      group: "sales",
      slug: "api-sales",
      code: `export const meta = { title: "API Sales v2" }; export async function run() { return { ok: true }; }`,
      force: true,
    });
    const restoreRes = await app.request("/api/codeflows/sales/api-sales/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: 1 }),
    });
    expect(restoreRes.status).toBe(200);
    const restored = (await restoreRes.json()) as { codeflow: { version: number; title: string } };
    expect(restored.codeflow.version).toBe(3);
    expect(restored.codeflow.title).toBe("API Sales");
  });
});
