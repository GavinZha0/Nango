import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compileNamedSql, ParquetSlotCache } from "@nango/domain-datasource";
import type { ISandboxAdapter } from "@nango/domain-sandbox";
import { NangoKernel } from "@nango/kernel";
import type { CodeflowRunResult, DataSourceConfig, TableBlockPayload } from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import { assembleCodeflowOutput } from "../src/assembler.js";
import { CodeflowExecutor } from "../src/executor.js";
import { parseCodeflowSource, resolveCodeflowInputs } from "../src/parser.js";
import { executeCodeflowScript } from "../src/runtime.js";

const cleanups: Array<() => void | Promise<void>> = [];

function createTestEnv(rowCount = 450) {
  const root = mkdtempSync(join(tmpdir(), "nango-codeflow-test-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(root, "sales.db");

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orders (id INTEGER PRIMARY KEY, region TEXT, amount REAL);
    CREATE TABLE notes (order_id INTEGER, note TEXT);
  `);
  const insOrder = db.prepare("INSERT INTO orders (id, region, amount) VALUES (?, ?, ?)");
  const insNote = db.prepare("INSERT INTO notes (order_id, note) VALUES (?, ?)");
  for (let i = 1; i <= rowCount; i++) {
    insOrder.run(i, i % 2 === 0 ? "US" : "EU", i * 10);
  }
  insNote.run(1, "Priority");
  insNote.run(2, "Flagged");
  db.close();

  const kernel = new NangoKernel({ dataDir });
  const parquetCache = new ParquetSlotCache(dataDir);
  const dataSources = new Map<string, DataSourceConfig>([
    [
      "sales_db",
      {
        id: "sales_db",
        name: "sales_db",
        description: "Test SQLite",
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
    [
      "pg_no_shared",
      {
        id: "pg_no_shared",
        name: "pg_no_shared",
        description: "PG with personal-only credential",
        enabled: true,
        kind: "database",
        provider: "postgres",
        host: "127.0.0.1",
        port: 5432,
        database: "analytics",
        credentialRef: "personal-only-cred",
        ssl: false,
        readOnly: true,
        tableAllowlist: [],
        tableDenylist: [],
        maxRows: 500_000,
        timeoutSec: 30,
      },
    ],
  ]);

  cleanups.push(async () => {
    await kernel.shutdown();
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Ignore Windows temp handle lag.
    }
  });

  return { root, dataDir, kernel, parquetCache, dataSources };
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

describe("Codeflow Slice 1: SQL params, complete data pipeline, isolation, and executor", () => {
  it("compiles named SQL params and runs full-data SQL -> Python -> conditional SQL with 300-row UI projection only", async () => {
    // 1. Named SQL compilation (ignores literals/comments/casts, expands arrays)
    const pgCompiled = compileNamedSql(
      "SELECT ':ignored', amount::text FROM orders WHERE region = :region AND id IN (:ids) -- :comment",
      { region: "US", ids: [1, 2, 3] },
      "postgres",
    );
    expect(pgCompiled.sql).toBe(
      "SELECT ':ignored', amount::text FROM orders WHERE region = $1 AND id IN ($2, $3, $4) -- :comment",
    );
    expect(pgCompiled.values).toEqual(["US", 1, 2, 3]);

    // 2. End-to-end 450-row pipeline: intermediate steps receive all 450 rows (never truncated)
    const { kernel, parquetCache, dataSources } = createTestEnv(450);
    let mountedOrdersPath = "";
    const fakePython: ISandboxAdapter = {
      mode: "wasm",
      isAvailable: () => true,
      async run(input) {
        mountedOrdersPath = input.datasetMounts?.orders ?? "";
        expect(existsSync(join(mountedOrdersPath, "part-001.parquet"))).toBe(true);
        // Read meta.json from mounted Parquet generation to verify all 450 rows reached Python
        const meta = JSON.parse(readFileSync(join(mountedOrdersPath, "meta.json"), "utf8")) as {
          totalRows: number;
        };
        const plotlyFigure = {
          data: [{ type: "bar", x: ["all"], y: [meta.totalRows] }],
          layout: {},
        };
        return {
          stdout: "",
          stderr: "",
          exitCode: 0,
          durationMs: 5,
          truncated: false,
          emittedValues: { fullRowCount: meta.totalRows, flaggedIds: [1, 2] },
          rawOutputs: [
            {
              kind: "plotly",
              name: "dist",
              base64: Buffer.from(JSON.stringify(plotlyFigure)).toString("base64"),
            },
          ],
        };
      },
    };

    const code = `
export const meta = {
  title: "Full Data Revenue Flow",
  description: "Revenue summary for {region} with Python {pandas}",
  inputs: {
    minAmount: { type: "number", label: "Min Amount", default: 0 },
  },
};

export async function run(inputs, nango) {
  const [orders, summary] = await Promise.all([
    nango.sql("sales_db", "SELECT id, region, amount FROM orders WHERE amount >= :minAmount", { minAmount: inputs.minAmount }),
    nango.sql("sales_db", "SELECT COUNT(*) AS cnt, SUM(amount) AS total FROM orders WHERE amount >= :minAmount", { minAmount: inputs.minAmount }),
  ]);

  const py = await nango.python({
    datasets: { orders },
    code: \`
import pandas as pd
import plotly.express as px
print('analyze full dataset')
\`,
  });

  const notes = py.values.flaggedIds.length
    ? await nango.sql("sales_db", "SELECT order_id, note FROM notes WHERE order_id IN (:ids)", { ids: py.values.flaggedIds })
    : nango.emptyTable(["order_id", "note"]);

  return {
    fullRowCount: py.values.fullRowCount,
    totalAmount: summary.rows[0].total,
    orders,
    notes,
    dist: py.charts.dist,
    trend: nango.echarts({ series: [{ type: "line", data: [1, 2, 3] }] }),
  };
}
`;
    const parsed = await parseCodeflowSource(code);
    const inputs = resolveCodeflowInputs(parsed.meta);
    const execOut = await executeCodeflowScript(code, inputs, {
      runId: "run_full_1",
      userId: "u_alice",
      dataSources,
      resolveSharedCredential: () => null,
      parquetCache,
      blobs: kernel.blobs,
      getSandboxAdapter: () => fakePython,
    });

    // Intermediate computation saw all 450 rows
    expect(execOut.results.fullRowCount).toBe(450);
    expect(execOut.results.totalAmount).toBe((450 * 451 * 10) / 2);
    expect(execOut.steps.map((s) => s.kind)).toEqual(["sql", "sql", "python", "sql"]);
    expect(execOut.steps[2]!.inputRefs).toContain("sql_1");

    // UI assembly projects DataTable to 300 rows while preserving full datasetRef for CSV export
    const assembled = await assembleCodeflowOutput({
      results: execOut.results,
      view: parsed.view,
      steps: execOut.steps,
      durationMs: execOut.durationMs,
      userId: "u_alice",
      parquetCache,
    });
    const ordersBlock = assembled.blocks.find((b) => b.blockId === "orders");
    const ordersPayload = ordersBlock!.payload as TableBlockPayload;
    expect(ordersPayload.rows).toHaveLength(300);
    expect(ordersPayload.totalRows).toBe(450);
    expect(ordersPayload.truncated).toBe(true);
    expect(ordersPayload.datasetRef).toBe("gen:run_full_1/sql_1");

    const exported = await parquetCache.exportSlotCsv("u_alice", ordersPayload.datasetRef!);
    expect(exported.totalRows).toBe(450);
  });

  it("validates static exports (A2UI template view, rejects import) and enforces sandbox/SQL/credential/MCP guards", async () => {
    await expect(
      parseCodeflowSource(
        `import fs from "node:fs"; export const meta = { title: "Bad" }; export async function run() { return {}; }`,
      ),
    ).rejects.toThrow(/import/i);

    const templateCode = `
export const meta = { title: "Template View" };
export const view = [
  { id: "root", component: "Column", children: ["kpi"] },
  { id: "kpi", component: "KpiCard", label: "Count", value: { "@path": "/count" } },
];
export async function run() { return { count: 42 }; }
`;
    const parsed = await parseCodeflowSource(templateCode);
    expect(parsed.view).toHaveLength(2);

    const { kernel, parquetCache, dataSources } = createTestEnv(5);
    const noopSandbox: ISandboxAdapter = {
      mode: "wasm",
      isAvailable: () => true,
      async run() {
        return { stdout: "", stderr: "", exitCode: 0, durationMs: 1, truncated: false };
      },
    };
    const baseBridges = {
      runId: "run_guard",
      userId: "u_alice",
      dataSources,
      resolveSharedCredential: () => null,
      parquetCache,
      blobs: kernel.blobs,
      getSandboxAdapter: () => noopSandbox,
      callReadOnlyMcp: async (toolName: string) => ({
        ok: false,
        error: `Tool '${toolName}' requires approval`,
      }),
    };

    // Infinite loop terminates cleanly by interrupt timeout
    await expect(
      executeCodeflowScript(
        `export const meta = { title: "Loop" }; export async function run() { while (true) {} }`,
        {},
        baseBridges,
        { timeoutMs: 1_000 },
      ),
    ).rejects.toThrow(/timed out/i);

    // No host globals (process / fetch)
    const envCheck = await executeCodeflowScript(
      `export const meta = { title: "Iso" }; export async function run() { return { hasProcess: typeof process !== "undefined", hasFetch: typeof fetch !== "undefined" }; }`,
      {},
      baseBridges,
    );
    expect(envCheck.results).toEqual({ hasProcess: false, hasFetch: false });

    // Write SQL blocked
    await expect(
      executeCodeflowScript(
        `export const meta = { title: "Write" }; export async function run(_, nango) { await nango.sql("sales_db", "DELETE FROM orders"); return {}; }`,
        {},
        baseBridges,
      ),
    ).rejects.toThrow(/read-only|DELETE|not allowed/i);

    // Personal-only credential blocked
    await expect(
      executeCodeflowScript(
        `export const meta = { title: "Cred" }; export async function run(_, nango) { await nango.sql("pg_no_shared", "SELECT 1"); return {}; }`,
        {},
        baseBridges,
      ),
    ).rejects.toThrow(/Shared credential/i);

    // Approval-gated MCP tool blocked
    await expect(
      executeCodeflowScript(
        `export const meta = { title: "Mcp" }; export async function run(_, nango) { await nango.mcp("dangerous_tool", {}); return {}; }`,
        {},
        baseBridges,
      ),
    ).rejects.toThrow(/requires approval/i);
  });

  it("executes via Kernel CodeflowExecutor, persists result to BlobStore, and cancels prior run on single-flight", async () => {
    const { kernel, parquetCache, dataSources } = createTestEnv(10);
    let releaseSlow!: () => void;
    let slowStarted!: () => void;
    const slowStartedP = new Promise<void>((r) => (slowStarted = r));
    const slowWaitP = new Promise<void>((r) => (releaseSlow = r));

    const slowSandbox: ISandboxAdapter = {
      mode: "wasm",
      isAvailable: () => true,
      async run(input) {
        if (input.code.includes("SLOW")) {
          slowStarted();
          await Promise.race([
            slowWaitP,
            new Promise<void>((r) =>
              input.signal?.addEventListener("abort", () => r(), { once: true }),
            ),
          ]);
          if (input.signal?.aborted) {
            return {
              stdout: "",
              stderr: "aborted",
              exitCode: 1,
              durationMs: 5,
              truncated: false,
              termination: "abort",
            };
          }
        }
        return {
          stdout: "",
          stderr: "",
          exitCode: 0,
          durationMs: 2,
          truncated: false,
          emittedValues: { ok: true },
        };
      },
    };

    const executor = new CodeflowExecutor({
      getDataSources: () => dataSources,
      resolveSharedCredential: () => null,
      parquetCache,
      blobs: kernel.blobs,
      getSandboxAdapter: () => slowSandbox,
    });
    kernel.registerExecutor(executor);
    kernel.boot();

    const s1 = kernel.createSession({ userId: "u_alice", activeAgentId: "general" });
    const s2 = kernel.createSession({ userId: "u_alice", activeAgentId: "general" });

    // 1. Single-flight: first slow run is superseded by second run on the same slug
    const t1 = kernel.submitTask({
      sessionId: s1.id,
      agentId: "codeflow",
      strategy: "codeflow",
      title: "Slow flow",
      goal: "Run slow flow",
      input: {
        slug: "rev-flow",
        code: `export const meta = { title: "Rev" }; export async function run(_, nango) { await nango.python({ code: "SLOW" }); return { v: 1 }; }`,
      },
    });
    await slowStartedP;

    const t2 = kernel.submitTask({
      sessionId: s2.id,
      agentId: "codeflow",
      strategy: "codeflow",
      title: "Fast flow",
      goal: "Run fast flow",
      input: {
        slug: "rev-flow",
        code: `export const meta = { title: "Rev" }; export async function run(_, nango) { const rows = await nango.sql("sales_db", "SELECT COUNT(*) AS cnt FROM orders"); return { cnt: rows.rows[0].cnt }; }`,
      },
    });
    releaseSlow();

    // Wait for both tasks to reach terminal state
    for (let i = 0; i < 60; i++) {
      const st1 = kernel.store.getTask(t1.id)?.status;
      const st2 = kernel.store.getTask(t2.id)?.status;
      if (
        st1 &&
        st2 &&
        ["completed", "failed", "cancelled"].includes(st1) &&
        ["completed", "failed", "cancelled"].includes(st2)
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(kernel.store.getTask(t1.id)?.status).toBe("cancelled");
    expect(kernel.store.getTask(t2.id)?.status).toBe("completed");

    const task2 = kernel.store.getTask(t2.id)!;
    const parsedSummary = JSON.parse(task2.outcomeSummary!) as { resultBlobPath: string };
    const persisted = JSON.parse(
      kernel.blobs.readText({
        blobId: "",
        path: parsedSummary.resultBlobPath,
        sha256: "",
        sizeBytes: 0,
        preview: "",
        contentType: "application/json",
      }),
    ) as CodeflowRunResult;
    expect(persisted.title).toBe("Rev");
    expect(persisted.steps).toHaveLength(1);
    expect(persisted.blocks[0]?.kind).toBe("markdown");
  });
});
