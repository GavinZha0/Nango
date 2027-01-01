// Embedded DuckDB 2.0 streaming Parquet cache with per-user slots and atomic swap.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { DEFAULT_USER_ID, NangoError } from "@nango/shared";
import type { ColumnSchema, RowBatch } from "./drivers.js";

const SAFE_DATASET_NAME = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const DEFAULT_TTL_SEC = 3600;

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

    const instance = await DuckDBInstance.create(":memory:", {
      memory_limit: "512MB",
      threads: "2",
    });
    const conn = await instance.connect();

    let columns: ColumnSchema[] = [];
    let colTypes: Array<"BIGINT" | "DOUBLE" | "BOOLEAN" | "VARCHAR"> = [];
    let totalRows = 0;
    const previewRows: Record<string, unknown>[] = [];
    let tableCreated = false;
    let appender: Awaited<ReturnType<typeof conn.createAppender>> | null = null;

    try {
      for await (const batch of opts.stream()) {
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

          if (previewRows.length < opts.previewLimit) {
            const clean: Record<string, unknown> = {};
            for (const col of columns) {
              clean[col.name] = sanitizePreviewValue(row[col.name]);
            }
            previewRows.push(clean);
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
      const escapedOut = tmpParquet.replace(/\\/g, "/").replace(/'/g, "''");
      await conn.run(
        `COPY __out TO '${escapedOut}' (FORMAT PARQUET, COMPRESSION ZSTD, ROW_GROUP_SIZE 100000)`,
      );

      const resolvedCols: ColumnSchema[] = columns.map((c, idx) => ({
        name: c.name,
        type: colTypes[idx] ?? c.type,
      }));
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

  async readSlot(
    userId: string,
    datasetName: string,
    limit: number,
  ): Promise<{ meta: SlotMeta; rows: Record<string, unknown>[]; truncated: boolean }> {
    assertDatasetName(datasetName);
    const dir = this.slotDir(userId || DEFAULT_USER_ID, datasetName);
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
    assertDatasetName(datasetName);
    const dir = this.slotDir(userId || DEFAULT_USER_ID, datasetName);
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
      const escapeCell = (val: unknown): string => {
        const clean = sanitizePreviewValue(val);
        if (clean === null || clean === undefined) return "";
        const str = typeof clean === "object" ? JSON.stringify(clean) : String(clean);
        return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
      };
      const lines = [headers.map(escapeCell).join(",")];
      for (const row of rows) {
        lines.push(headers.map((h) => escapeCell(row[h])).join(","));
      }
      return {
        filename: `${datasetName}.csv`,
        csv: lines.join("\r\n"),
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
