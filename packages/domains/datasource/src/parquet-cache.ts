// Embedded DuckDB 2.0 streaming Parquet cache with per-user slots and atomic swap.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { DEFAULT_USER_ID, NangoError, rowsToCsv, type TableData } from "@nango/shared";
import type { ColumnSchema, RowBatch } from "./drivers.js";

const SAFE_DATASET_NAME = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const SAFE_GEN_REF = /^gen:([a-zA-Z0-9_-]{1,80})\/([a-zA-Z0-9_-]{1,80})$/;
const DEFAULT_TTL_SEC = 3600;
const INLINE_TABLE_MAX_ROWS = 1_000;
const INLINE_TABLE_MAX_BYTES = 1024 * 1024;

export interface SlotMeta {
  datasetName: string;
  dataSourceId: string;
  queryHash: string;
  columns: ColumnSchema[];
  totalRows: number;
  createdAt: string;
  ttlSec: number;
}

export interface ParquetExtractOutput {
  datasetName: string;
  virtualPath: string;
  parquetPath: string;
  columns: ColumnSchema[];
  totalRows: number;
  returnedRows: number;
  rows: Record<string, unknown>[];
  truncated: boolean;
  cacheHit: boolean;
  replacedPrior: boolean;
}

function assertDatasetName(name: string): void {
  if (!SAFE_DATASET_NAME.test(name)) {
    throw new NangoError(
      "INVALID_STATE",
      `Invalid dataset name '${name}'. Use lowercase letters, digits, '-' or '_'.`,
    );
  }
}

function sqlIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function inferDuckDbType(values: unknown[]): "BIGINT" | "DOUBLE" | "BOOLEAN" | "VARCHAR" {
  let sawBigInt = false;
  let sawNumber = false;
  let sawBool = false;
  for (const v of values) {
    if (v === null || v === undefined) continue;
    if (typeof v === "boolean") {
      sawBool = true;
    } else if (typeof v === "bigint") {
      sawBigInt = true;
    } else if (typeof v === "number") {
      // Always map JS numbers to DOUBLE so integer-looking sample rows never truncate later decimals.
      sawNumber = true;
    } else {
      return "VARCHAR";
    }
  }
  if (sawBool && !sawBigInt && !sawNumber) return "BOOLEAN";
  if (sawNumber && !sawBool) return "DOUBLE";
  if (sawBigInt && !sawBool) return "BIGINT";
  return "VARCHAR";
}

function sanitizePreviewValue(v: unknown): unknown {
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v)) return `<Buffer ${v.length} bytes>`;
  return v;
}

export function computeQueryHash(dataSourceId: string, sql: string, maxRows: number): string {
  return createHash("sha256")
    .update(`${dataSourceId}\0${sql.trim()}\0${maxRows}`)
    .digest("hex")
    .slice(0, 24);
}

export class ParquetSlotCache {
  readonly cacheRoot: string;

  constructor(dataDir: string) {
    this.cacheRoot = join(dataDir, "cache", "datasource");
    mkdirSync(this.cacheRoot, { recursive: true });
  }

  private slotDir(userId: string, datasetName: string): string {
    const safeUser = userId.replace(/[^a-zA-Z0-9_-]/g, "_") || DEFAULT_USER_ID;
    return join(this.cacheRoot, "slots", safeUser, datasetName);
  }

  private generationDir(runId: string, stepId: string): string {
    return join(this.cacheRoot, "gen", runId, stepId);
  }

  resolveDatasetDir(userId: string, datasetRef: string): string {
    const genMatch = SAFE_GEN_REF.exec(datasetRef);
    if (genMatch) {
      return this.generationDir(genMatch[1]!, genMatch[2]!);
    }
    assertDatasetName(datasetRef);
    return this.slotDir(userId || DEFAULT_USER_ID, datasetRef);
  }

  private async streamBatchesToParquet(
    parquetPath: string,
    stream: () => AsyncIterable<RowBatch>,
    collectRowLimit: number,
  ): Promise<{
    columns: ColumnSchema[];
    totalRows: number;
    collectedRows: Record<string, unknown>[];
  }> {
    const instance = await DuckDBInstance.create(":memory:", {
      memory_limit: "512MB",
      threads: "2",
    });
    const conn = await instance.connect();

    let columns: ColumnSchema[] = [];
    let colTypes: Array<"BIGINT" | "DOUBLE" | "BOOLEAN" | "VARCHAR"> = [];
    let totalRows = 0;
    const collectedRows: Record<string, unknown>[] = [];
    let tableCreated = false;
    let appender: Awaited<ReturnType<typeof conn.createAppender>> | null = null;

    try {
      for await (const batch of stream()) {
        if (batch.rows.length === 0) continue;

        if (!tableCreated) {
          columns = batch.columns;
          colTypes = columns.map((col) =>
            inferDuckDbType(batch.rows.slice(0, 100).map((r) => r[col.name])),
          );
          const colDefs = columns
            .map((col, idx) => `${sqlIdent(col.name)} ${colTypes[idx]}`)
            .join(", ");
          await conn.run(`CREATE TEMP TABLE __out (${colDefs})`);
          appender = await conn.createAppender("__out");
          tableCreated = true;
        }

        for (const row of batch.rows) {
          for (let i = 0; i < columns.length; i++) {
            const val = row[columns[i]!.name];
            const colType = colTypes[i]!;
            if (val === null || val === undefined) {
              appender!.appendNull();
            } else if (colType === "BOOLEAN") {
              appender!.appendBoolean(Boolean(val));
            } else if (colType === "BIGINT") {
              if (typeof val === "bigint") {
                appender!.appendBigInt(val);
              } else {
                const num = Number(val);
                if (Number.isFinite(num)) appender!.appendBigInt(BigInt(Math.trunc(num)));
                else appender!.appendNull();
              }
            } else if (colType === "DOUBLE") {
              const num = Number(val);
              if (Number.isFinite(num)) appender!.appendDouble(num);
              else appender!.appendNull();
            } else if (val instanceof Date) {
              appender!.appendVarchar(val.toISOString());
            } else if (typeof val === "object") {
              appender!.appendVarchar(JSON.stringify(val));
            } else {
              appender!.appendVarchar(String(val));
            }
          }
          appender!.endRow();
          totalRows++;

          if (collectedRows.length < collectRowLimit) {
            const clean: Record<string, unknown> = {};
            for (const col of columns) {
              clean[col.name] = sanitizePreviewValue(row[col.name]);
            }
            collectedRows.push(clean);
          }
        }
        appender!.flushSync();
      }

      if (appender) {
        appender.closeSync();
        appender = null;
      }

      if (!tableCreated) {
        await conn.run("CREATE TEMP TABLE __out (_empty VARCHAR)");
      }
      const escapedOut = parquetPath.replace(/\\/g, "/").replace(/'/g, "''");
      await conn.run(
        `COPY __out TO '${escapedOut}' (FORMAT PARQUET, COMPRESSION ZSTD, ROW_GROUP_SIZE 100000)`,
      );

      const resolvedCols: ColumnSchema[] = columns.map((c, idx) => ({
        name: c.name,
        type: colTypes[idx] ?? c.type,
      }));
      return { columns: resolvedCols, totalRows, collectedRows };
    } finally {
      try {
        appender?.closeSync();
      } catch {
        // ignore
      }
      conn.closeSync();
      instance.closeSync();
    }
  }

  async writeOrReadSlot(opts: {
    userId?: string;
    dataSourceId: string;
    datasetName: string;
    sql: string;
    maxRows: number;
    previewLimit: number;
    forceRefresh?: boolean;
    ttlSec?: number;
    stream: () => AsyncIterable<RowBatch>;
  }): Promise<ParquetExtractOutput> {
    assertDatasetName(opts.datasetName);
    const userId = opts.userId ?? DEFAULT_USER_ID;
    const ttlSec = opts.ttlSec ?? DEFAULT_TTL_SEC;
    const queryHash = computeQueryHash(opts.dataSourceId, opts.sql, opts.maxRows);
    const dir = this.slotDir(userId, opts.datasetName);
    const metaPath = join(dir, "meta.json");
    const parquetPath = join(dir, "part-001.parquet");
    const virtualPath = `./tmp/data/${opts.datasetName}/`;

    // 1. Check warm slot cache
    let replacedPrior = false;
    if (existsSync(metaPath) && existsSync(parquetPath)) {
      try {
        const meta = JSON.parse(readFileSync(metaPath, "utf8")) as SlotMeta;
        const ageSec = (Date.now() - Date.parse(meta.createdAt)) / 1000;
        if (!opts.forceRefresh && meta.queryHash === queryHash && ageSec < meta.ttlSec) {
          const previewRows = await this.readPreviewFromParquet(parquetPath, opts.previewLimit);
          return {
            datasetName: opts.datasetName,
            virtualPath,
            parquetPath,
            columns: meta.columns,
            totalRows: meta.totalRows,
            returnedRows: previewRows.length,
            rows: previewRows,
            truncated: previewRows.length < meta.totalRows,
            cacheHit: true,
            replacedPrior: false,
          };
        }
        replacedPrior = true;
      } catch {
        replacedPrior = true;
      }
    }

    // 2. Stream source batches into in-memory DuckDB -> flush to ZSTD Parquet
    const tmpDir = `${dir}.tmp-${process.pid}-${Date.now()}`;
    mkdirSync(tmpDir, { recursive: true });
    const tmpParquet = join(tmpDir, "part-001.parquet");

    try {
      const {
        columns: resolvedCols,
        totalRows,
        collectedRows: previewRows,
      } = await this.streamBatchesToParquet(tmpParquet, opts.stream, opts.previewLimit);

      const meta: SlotMeta = {
        datasetName: opts.datasetName,
        dataSourceId: opts.dataSourceId,
        queryHash,
        columns: resolvedCols,
        totalRows,
        createdAt: new Date().toISOString(),
        ttlSec,
      };
      writeFileSync(join(tmpDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");

      // Atomic swap into slot directory
      mkdirSync(join(dir, ".."), { recursive: true });
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      renameSync(tmpDir, dir);

      return {
        datasetName: opts.datasetName,
        virtualPath,
        parquetPath,
        columns: resolvedCols,
        totalRows,
        returnedRows: previewRows.length,
        rows: previewRows,
        truncated: previewRows.length < totalRows,
        cacheHit: false,
        replacedPrior,
      };
    } catch (err) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }
  }

  // Write an immutable, complete Parquet generation for a Codeflow step (never truncates rows).
  async writeGeneration(opts: {
    runId: string;
    stepId: string;
    dataSourceId: string;
    stream: () => AsyncIterable<RowBatch>;
  }): Promise<TableData> {
    const datasetRef = `gen:${opts.runId}/${opts.stepId}`;
    const dir = this.generationDir(opts.runId, opts.stepId);
    const tmpDir = `${dir}.tmp-${process.pid}-${Date.now()}`;
    mkdirSync(tmpDir, { recursive: true });
    const tmpParquet = join(tmpDir, "part-001.parquet");

    try {
      const { columns, totalRows, collectedRows } = await this.streamBatchesToParquet(
        tmpParquet,
        opts.stream,
        INLINE_TABLE_MAX_ROWS,
      );
      const meta: SlotMeta = {
        datasetName: datasetRef,
        dataSourceId: opts.dataSourceId,
        queryHash: `${opts.runId}:${opts.stepId}`,
        columns,
        totalRows,
        createdAt: new Date().toISOString(),
        ttlSec: DEFAULT_TTL_SEC,
      };
      writeFileSync(join(tmpDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
      mkdirSync(join(dir, ".."), { recursive: true });
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      renameSync(tmpDir, dir);

      const inlineOk =
        totalRows <= INLINE_TABLE_MAX_ROWS &&
        Buffer.byteLength(JSON.stringify(collectedRows), "utf8") <= INLINE_TABLE_MAX_BYTES;

      return {
        kind: "table",
        storage: inlineOk ? "inline" : "dataset",
        complete: true,
        schema: columns,
        rowCount: totalRows,
        ...(inlineOk ? { rows: collectedRows } : {}),
        datasetRef,
        provenance: {
          sourceKind: "sql",
          dataSourceId: opts.dataSourceId,
          stepId: opts.stepId,
          runId: opts.runId,
        },
      };
    } catch (err) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }
  }

  async writeParquetBufferGeneration(opts: {
    runId: string;
    stepId: string;
    parquetBytes: Buffer;
  }): Promise<TableData> {
    const datasetRef = `gen:${opts.runId}/${opts.stepId}`;
    const dir = this.generationDir(opts.runId, opts.stepId);
    const tmpDir = `${dir}.tmp-${process.pid}-${Date.now()}`;
    mkdirSync(tmpDir, { recursive: true });
    const tmpParquet = join(tmpDir, "part-001.parquet");

    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    try {
      writeFileSync(tmpParquet, opts.parquetBytes);
      const escaped = tmpParquet.replace(/\\/g, "/").replace(/'/g, "''");
      const descReader = await conn.runAndReadAll(
        `DESCRIBE SELECT * FROM read_parquet('${escaped}')`,
      );
      const columns: ColumnSchema[] = descReader.getRowObjects().map((r) => ({
        name: String(r.column_name),
        type: String(r.column_type ?? "VARCHAR"),
      }));
      const countReader = await conn.runAndReadAll(
        `SELECT COUNT(*)::BIGINT AS cnt FROM read_parquet('${escaped}')`,
      );
      const totalRows = Number(countReader.getRowObjects()[0]?.cnt ?? 0);

      let inlineRows: Record<string, unknown>[] | undefined;
      if (totalRows <= INLINE_TABLE_MAX_ROWS) {
        const rows = await this.readPreviewFromParquet(tmpParquet, INLINE_TABLE_MAX_ROWS);
        if (Buffer.byteLength(JSON.stringify(rows), "utf8") <= INLINE_TABLE_MAX_BYTES) {
          inlineRows = rows;
        }
      }

      const meta: SlotMeta = {
        datasetName: datasetRef,
        dataSourceId: "python",
        queryHash: `${opts.runId}:${opts.stepId}`,
        columns,
        totalRows,
        createdAt: new Date().toISOString(),
        ttlSec: DEFAULT_TTL_SEC,
      };
      writeFileSync(join(tmpDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
      mkdirSync(join(dir, ".."), { recursive: true });
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      renameSync(tmpDir, dir);

      return {
        kind: "table",
        storage: inlineRows ? "inline" : "dataset",
        complete: true,
        schema: columns,
        rowCount: totalRows,
        ...(inlineRows ? { rows: inlineRows } : {}),
        datasetRef,
        provenance: {
          sourceKind: "python",
          stepId: opts.stepId,
          runId: opts.runId,
        },
      };
    } catch (err) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  }

  sweepStaleGenerations(maxAgeMs = 24 * 3_600_000): number {
    const genRoot = join(this.cacheRoot, "gen");
    if (!existsSync(genRoot)) return 0;
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const entry of readdirSync(genRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const abs = join(genRoot, entry.name);
      try {
        if (entry.name.includes(".tmp-") || statSync(abs).mtimeMs < cutoff) {
          rmSync(abs, { recursive: true, force: true });
          removed++;
        }
      } catch {
        // Ignore concurrent cleanup.
      }
    }
    return removed;
  }

  async readSlot(
    userId: string,
    datasetName: string,
    limit: number,
  ): Promise<{ meta: SlotMeta; rows: Record<string, unknown>[]; truncated: boolean }> {
    const dir = this.resolveDatasetDir(userId || DEFAULT_USER_ID, datasetName);
    const metaPath = join(dir, "meta.json");
    const parquetPath = join(dir, "part-001.parquet");
    if (!existsSync(metaPath) || !existsSync(parquetPath)) {
      throw new NangoError("NOT_FOUND", `Dataset '${datasetName}' not found.`);
    }
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as SlotMeta;
    const rows = await this.readPreviewFromParquet(parquetPath, limit);
    return { meta, rows, truncated: rows.length < meta.totalRows };
  }

  async exportSlotCsv(
    userId: string,
    datasetName: string,
  ): Promise<{ filename: string; csv: string; totalRows: number }> {
    const dir = this.resolveDatasetDir(userId || DEFAULT_USER_ID, datasetName);
    const metaPath = join(dir, "meta.json");
    const parquetPath = join(dir, "part-001.parquet");
    if (!existsSync(metaPath) || !existsSync(parquetPath)) {
      throw new NangoError("NOT_FOUND", `Dataset '${datasetName}' not found.`);
    }
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as SlotMeta;
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    try {
      const escaped = parquetPath.replace(/\\/g, "/").replace(/'/g, "''");
      const reader = await conn.runAndReadAll(`SELECT * FROM read_parquet('${escaped}')`);
      const rows = reader.getRowObjects();
      const headers =
        meta.columns.length > 0
          ? meta.columns.map((c) => c.name)
          : rows[0]
            ? Object.keys(rows[0])
            : [];
      const sanitizedRows = rows.map((row) => {
        const clean: Record<string, unknown> = {};
        for (const h of headers) clean[h] = sanitizePreviewValue(row[h]);
        return clean;
      });
      const safeName = datasetName.replace(/[^a-zA-Z0-9_-]+/g, "_");
      return {
        filename: `${safeName}.csv`,
        csv: rowsToCsv(headers, sanitizedRows),
        totalRows: rows.length,
      };
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  }

  async writeParquetBufferSlot(opts: {
    userId?: string;
    datasetName: string;
    parquetBytes: Buffer;
    dataSourceId?: string;
    ttlSec?: number;
  }): Promise<SlotMeta> {
    assertDatasetName(opts.datasetName);
    const userId = opts.userId ?? DEFAULT_USER_ID;
    const ttlSec = opts.ttlSec ?? DEFAULT_TTL_SEC;
    const dir = this.slotDir(userId, opts.datasetName);
    const tmpDir = `${dir}.tmp-${process.pid}-${Date.now()}`;
    mkdirSync(tmpDir, { recursive: true });
    const tmpParquet = join(tmpDir, "part-001.parquet");

    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    try {
      writeFileSync(tmpParquet, opts.parquetBytes);
      const escaped = tmpParquet.replace(/\\/g, "/").replace(/'/g, "''");
      const descReader = await conn.runAndReadAll(
        `DESCRIBE SELECT * FROM read_parquet('${escaped}')`,
      );
      const columns: ColumnSchema[] = descReader.getRowObjects().map((r) => ({
        name: String(r.column_name ?? ""),
        type: String(r.column_type ?? "VARCHAR"),
      }));
      const cntReader = await conn.runAndReadAll(
        `SELECT COUNT(*) AS cnt FROM read_parquet('${escaped}')`,
      );
      const totalRows = Number(cntReader.getRowObjects()[0]?.cnt ?? 0);
      const queryHash = createHash("sha256").update(opts.parquetBytes).digest("hex").slice(0, 24);
      const meta: SlotMeta = {
        datasetName: opts.datasetName,
        dataSourceId: opts.dataSourceId ?? "sandbox",
        queryHash,
        columns,
        totalRows,
        createdAt: new Date().toISOString(),
        ttlSec,
      };
      writeFileSync(join(tmpDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
      mkdirSync(join(dir, ".."), { recursive: true });
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      renameSync(tmpDir, dir);
      return meta;
    } catch (err) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  }

  private async readPreviewFromParquet(
    parquetPath: string,
    limit: number,
  ): Promise<Record<string, unknown>[]> {
    const instance = await DuckDBInstance.create(":memory:");
    const conn = await instance.connect();
    try {
      const escaped = parquetPath.replace(/\\/g, "/").replace(/'/g, "''");
      const reader = await conn.runAndReadAll(
        `SELECT * FROM read_parquet('${escaped}') LIMIT ${Math.max(0, Math.round(limit))}`,
      );
      return reader.getRowObjects().map((row) => {
        const clean: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row)) {
          clean[k] = sanitizePreviewValue(v);
        }
        return clean;
      });
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  }
}
