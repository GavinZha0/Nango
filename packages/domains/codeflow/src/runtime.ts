// QuickJS WASM async orchestrator for Codeflow using deferred promises and host-driven job pumping.
import {
  compileNamedSql,
  getDataSourceDriver,
  validateSqlAgainstPolicy,
  type DataSourceAuthMaterial,
  type ParquetSlotCache,
} from "@nango/domain-datasource";
import type { ISandboxAdapter } from "@nango/domain-sandbox";
import type { BlobStore } from "@nango/kernel";
import {
  NangoError,
  type CodeflowStep,
  type DataSourceConfig,
  type TableData,
} from "@nango/shared";
import {
  getQuickJS,
  type QuickJSDeferredPromise,
  type QuickJSWASMModule,
} from "quickjs-emscripten";
import { transformCodeflowSource } from "./parser.js";

export interface CodeflowMcpCallResult {
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface CodeflowHostBridges {
  runId: string;
  userId: string;
  dataSources: ReadonlyMap<string, DataSourceConfig>;
  resolveSharedCredential: (credentialRef: string) => DataSourceAuthMaterial | null;
  parquetCache: ParquetSlotCache;
  blobs: BlobStore;
  getSandboxAdapter: () => ISandboxAdapter;
  callReadOnlyMcp?: (
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<CodeflowMcpCallResult>;
}

export interface CodeflowRuntimeOptions {
  timeoutMs?: number;
  memoryLimitMb?: number;
  signal?: AbortSignal;
  onStep?: (step: CodeflowStep) => void;
}

export interface CodeflowExecOutput {
  results: Record<string, unknown>;
  steps: CodeflowStep[];
  logs: string[];
  durationMs: number;
}

let cachedModule: Promise<QuickJSWASMModule> | null = null;
function loadQuickJs(): Promise<QuickJSWASMModule> {
  if (!cachedModule) cachedModule = getQuickJS();
  return cachedModule;
}

function isTableData(v: unknown): v is TableData {
  return Boolean(v && typeof v === "object" && (v as { kind?: unknown }).kind === "table");
}

function extractStepInputRefs(value: unknown): string[] {
  const refs = new Set<string>();
  const walk = (v: unknown) => {
    if (!v || typeof v !== "object") return;
    if (isTableData(v)) {
      if (v.provenance?.stepId) refs.add(v.provenance.stepId);
      else if (v.datasetRef) refs.add(v.datasetRef);
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    for (const val of Object.values(v as Record<string, unknown>)) walk(val);
  };
  walk(value);
  return [...refs];
}

export async function executeCodeflowScript(
  source: string,
  inputs: Record<string, unknown>,
  bridges: CodeflowHostBridges,
  opts: CodeflowRuntimeOptions = {},
): Promise<CodeflowExecOutput> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(1_000, Math.min(600_000, opts.timeoutMs ?? 120_000));
  const memoryBytes = Math.max(16, Math.min(128, opts.memoryLimitMb ?? 64)) * 1024 * 1024;
  const deadline = startedAt + timeoutMs;

  const abortCtrl = new AbortController();
  const onExternalAbort = () => abortCtrl.abort(opts.signal?.reason ?? "aborted");
  if (opts.signal?.aborted) {
    throw new NangoError("ABORTED", "Codeflow execution aborted before start.");
  }
  opts.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timeoutTimer = setTimeout(() => abortCtrl.abort("timeout"), timeoutMs);

  const steps: CodeflowStep[] = [];
  const logs: string[] = [];
  let stepCounter = 0;

  const recordStep = (step: CodeflowStep) => {
    steps.push(step);
    opts.onStep?.(step);
  };

  // Host primitive implementations (always complete data, zero truncation).
  const runSqlStep = async (
    sourceId: string,
    rawSql: string,
    params?: Record<string, unknown>,
  ): Promise<TableData> => {
    const stepId = `sql_${++stepCounter}`;
    const stepStart = Date.now();
    const inputRefs = extractStepInputRefs(params);
    try {
      const ds = bridges.dataSources.get(sourceId);
      if (!ds || !ds.enabled) {
        throw new NangoError("NOT_FOUND", `Data source '${sourceId}' not found or disabled.`);
      }
      const compiled = compileNamedSql(rawSql, params, ds.provider);
      const policy = validateSqlAgainstPolicy(compiled.sql, ds.provider, {
        readOnly: true,
        tableAllowlist: ds.tableAllowlist,
        tableDenylist: ds.tableDenylist,
      });
      if (!policy.ok) {
        throw new NangoError("POLICY_DENIED", policy.reason ?? "SQL blocked by read-only policy.");
      }
      let auth: DataSourceAuthMaterial | null = null;
      if (ds.provider !== "sqlite") {
        if (!ds.credentialRef) {
          throw new NangoError(
            "POLICY_DENIED",
            `Data source '${sourceId}' must reference a shared credential for Codeflow execution.`,
          );
        }
        auth = bridges.resolveSharedCredential(ds.credentialRef);
        if (!auth) {
          throw new NangoError(
            "POLICY_DENIED",
            `Shared credential '${ds.credentialRef}' not found for data source '${sourceId}' (personal credentials cannot be used in Codeflow).`,
          );
        }
      }

      const driver = getDataSourceDriver(ds.provider);
      const table = await bridges.parquetCache.writeGeneration({
        runId: bridges.runId,
        stepId,
        dataSourceId: ds.id,
        stream: () =>
          driver.streamQuery(ds, auth, compiled.sql, {
            maxRows: ds.maxRows,
            timeoutMs: ds.timeoutSec * 1000,
            params: compiled.values,
            signal: abortCtrl.signal,
          }),
      });
      recordStep({
        stepId,
        kind: "sql",
        label: `sql:${sourceId}`,
        inputRefs,
        outputRef: table.datasetRef,
        rowCount: table.rowCount,
        durationMs: Date.now() - stepStart,
        status: "ok",
      });
      return table;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordStep({
        stepId,
        kind: "sql",
        label: `sql:${sourceId}`,
        inputRefs,
        durationMs: Date.now() - stepStart,
        status: "error",
        error: msg,
      });
      throw err;
    }
  };

  const runPythonStep = async (spec: {
    datasets?: Record<string, TableData>;
    params?: Record<string, unknown>;
    code: string;
  }): Promise<{
    values: Record<string, unknown>;
    tables: Record<string, TableData>;
    charts: Record<
      string,
      { kind: "chart"; engine: "echarts" | "plotly"; option?: unknown; figure?: unknown }
    >;
    images: Record<
      string,
      { kind: "image"; blobPath: string; mimeType: string; alt?: string; caption?: string }
    >;
  }> => {
    const stepId = `py_${++stepCounter}`;
    const stepStart = Date.now();
    const inputRefs = extractStepInputRefs(spec.datasets);
    try {
      const datasetMounts: Record<string, string> = {};
      let inlineIdx = 0;
      for (const [alias, tbl] of Object.entries(spec.datasets ?? {})) {
        if (!isTableData(tbl)) {
          throw new NangoError(
            "INVALID_STATE",
            `Python dataset '${alias}' must be a complete TableData.`,
          );
        }
        if (tbl.datasetRef) {
          datasetMounts[alias] = bridges.parquetCache.resolveDatasetDir(
            bridges.userId,
            tbl.datasetRef,
          );
        } else {
          // Materialize inline-only TableData (e.g. nango.emptyTable) to a generation Parquet so Python reads it identically.
          const gen = await bridges.parquetCache.writeGeneration({
            runId: bridges.runId,
            stepId: `${stepId}_in_${++inlineIdx}`,
            dataSourceId: "inline",
            stream: async function* () {
              yield {
                columns: tbl.schema.map((c) => ({ name: c.name, type: c.type ?? "VARCHAR" })),
                rows: tbl.rows ?? [],
              };
            },
          });
          datasetMounts[alias] = bridges.parquetCache.resolveDatasetDir(
            bridges.userId,
            gen.datasetRef!,
          );
        }
      }

      const adapter = bridges.getSandboxAdapter();
      const out = await adapter.run({
        code: spec.code,
        language: "python",
        datasetMounts,
        params: spec.params,
        userId: bridges.userId,
        timeoutMs: Math.max(5_000, deadline - Date.now()),
        signal: abortCtrl.signal,
      });

      if (out.exitCode !== 0 || out.termination) {
        const errDetail = out.stderr.trim() || out.termination || `exitCode=${out.exitCode}`;
        throw new NangoError("INTERNAL", `Python step failed: ${errDetail.slice(0, 1000)}`);
      }

      const tables: Record<string, TableData> = {};
      const charts: Record<
        string,
        { kind: "chart"; engine: "echarts" | "plotly"; option?: unknown; figure?: unknown }
      > = {};
      const images: Record<
        string,
        { kind: "image"; blobPath: string; mimeType: string; alt?: string; caption?: string }
      > = {};

      let outIdx = 0;
      for (const raw of out.rawOutputs ?? []) {
        outIdx++;
        const key = raw.name?.trim() || `${raw.kind}_${outIdx}`;
        const bytes = Buffer.from(raw.base64, "base64");
        if (raw.kind === "table") {
          tables[key] = await bridges.parquetCache.writeParquetBufferGeneration({
            runId: bridges.runId,
            stepId: `${stepId}_t_${outIdx}`,
            parquetBytes: bytes,
          });
        } else if (raw.kind === "plotly") {
          charts[key] = {
            kind: "chart",
            engine: "plotly",
            figure: JSON.parse(bytes.toString("utf8")),
          };
        } else if (raw.kind === "echarts") {
          charts[key] = {
            kind: "chart",
            engine: "echarts",
            option: JSON.parse(bytes.toString("utf8")),
          };
        } else if (raw.kind === "image") {
          const mimeType = raw.mimeType ?? "image/webp";
          const { blobRef } = bridges.blobs.maybeExternalize(bytes, mimeType);
          images[key] = {
            kind: "image",
            blobPath: blobRef!.path,
            mimeType,
            ...(raw.title ? { caption: raw.title, alt: raw.title } : {}),
          };
        }
      }

      recordStep({
        stepId,
        kind: "python",
        label: "python",
        inputRefs,
        durationMs: Date.now() - stepStart,
        status: "ok",
      });
      return { values: out.emittedValues ?? {}, tables, charts, images };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordStep({
        stepId,
        kind: "python",
        label: "python",
        inputRefs,
        durationMs: Date.now() - stepStart,
        status: "error",
        error: msg,
      });
      throw err;
    }
  };

  const runMcpStep = async (
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<unknown> => {
    const stepId = `mcp_${++stepCounter}`;
    const stepStart = Date.now();
    try {
      if (!bridges.callReadOnlyMcp) {
        throw new NangoError(
          "POLICY_DENIED",
          "MCP calls are not enabled in this Codeflow runtime.",
        );
      }
      const res = await bridges.callReadOnlyMcp(toolName, args, abortCtrl.signal);
      if (!res.ok) {
        throw new NangoError("POLICY_DENIED", res.error ?? `MCP tool '${toolName}' failed.`);
      }
      recordStep({
        stepId,
        kind: "mcp",
        label: `mcp:${toolName}`,
        inputRefs: [],
        durationMs: Date.now() - stepStart,
        status: "ok",
      });
      return res.data;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordStep({
        stepId,
        kind: "mcp",
        label: `mcp:${toolName}`,
        inputRefs: [],
        durationMs: Date.now() - stepStart,
        status: "error",
        error: msg,
      });
      throw err;
    }
  };

  // Run JS orchestrator inside isolated QuickJS WASM VM with deferred-promise bridging.
  const QuickJS = await loadQuickJs();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(memoryBytes);
  runtime.setMaxStackSize(512 * 1024);
  runtime.setInterruptHandler(() => abortCtrl.signal.aborted || Date.now() > deadline);

  const vm = runtime.newContext();
  const pendingDeferreds = new Set<QuickJSDeferredPromise>();
  const settledQueue: Array<{ deferred: QuickJSDeferredPromise; ok: boolean; value: unknown }> = [];
  let wakeHost: (() => void) | null = null;
  const notifyHost = () => {
    const fn = wakeHost;
    wakeHost = null;
    fn?.();
  };

  const bridgeAsync = (fnName: string, handler: (args: unknown[]) => Promise<unknown>) => {
    const hostFn = vm.newFunction(fnName, (...argHandles) => {
      const parsedArgs = argHandles.map((h) => vm.dump(h));
      const deferred = vm.newPromise();
      pendingDeferreds.add(deferred);
      void handler(parsedArgs).then(
        (val) => {
          settledQueue.push({ deferred, ok: true, value: val });
          notifyHost();
        },
        (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          settledQueue.push({ deferred, ok: false, value: msg });
          notifyHost();
        },
      );
      return deferred.handle;
    });
    vm.setProp(vm.global, fnName, hostFn);
    hostFn.dispose();
  };

  try {
    // Capture bounded console.log (zero host I/O).
    const logFn = vm.newFunction("log", (...args) => {
      if (logs.length >= 200) return;
      const line = args
        .map((h) => {
          const val = vm.dump(h);
          return typeof val === "string" ? val : JSON.stringify(val);
        })
        .join(" ");
      logs.push(line.slice(0, 4096));
    });
    const consoleObj = vm.newObject();
    vm.setProp(consoleObj, "log", logFn);
    vm.setProp(vm.global, "console", consoleObj);
    consoleObj.dispose();
    logFn.dispose();

    bridgeAsync("__nango_sql", async ([src, sql, params]) => {
      if (typeof src !== "string" || typeof sql !== "string") {
        throw new NangoError(
          "INVALID_STATE",
          "nango.sql(sourceId, sql, params?) requires string arguments.",
        );
      }
      return runSqlStep(src, sql, (params as Record<string, unknown> | undefined) ?? undefined);
    });
    bridgeAsync("__nango_python", async ([spec]) => {
      if (
        !spec ||
        typeof spec !== "object" ||
        typeof (spec as { code?: unknown }).code !== "string"
      ) {
        throw new NangoError(
          "INVALID_STATE",
          "nango.python({ datasets?, params?, code }) requires code.",
        );
      }
      return runPythonStep(
        spec as {
          datasets?: Record<string, TableData>;
          params?: Record<string, unknown>;
          code: string;
        },
      );
    });
    bridgeAsync("__nango_mcp", async ([toolName, args]) => {
      if (typeof toolName !== "string") {
        throw new NangoError(
          "INVALID_STATE",
          "nango.mcp(toolName, args?) requires a string toolName.",
        );
      }
      return runMcpStep(toolName, (args as Record<string, unknown> | undefined) ?? {});
    });

    const root = { settled: false, ok: false, payload: undefined as unknown };

    const doneFn = vm.newFunction("__nango_done", (okHandle, valHandle) => {
      root.settled = true;
      root.ok = Boolean(vm.dump(okHandle));
      root.payload = vm.dump(valHandle);
      notifyHost();
    });
    vm.setProp(vm.global, "__nango_done", doneFn);
    doneFn.dispose();

    const inputsHandle = vm.newString(JSON.stringify(inputs));
    vm.setProp(vm.global, "__NANGO_INPUTS_RAW__", inputsHandle);
    inputsHandle.dispose();

    const transformed = transformCodeflowSource(source);
    const harness = `
const __nango = Object.freeze({
  sql: (source, sql, params) => __nango_sql(source, sql, params),
  python: (spec) => __nango_python(spec),
  mcp: (toolName, args) => __nango_mcp(toolName, args),
  echarts: (option) => ({ kind: "chart", engine: "echarts", option }),
  emptyTable: (columns) => ({
    kind: "table",
    storage: "inline",
    complete: true,
    schema: (Array.isArray(columns) ? columns : []).map((c) => typeof c === "string" ? { name: c, type: "VARCHAR" } : c),
    rowCount: 0,
    rows: [],
  }),
});
const __inputs = Object.freeze(JSON.parse(__NANGO_INPUTS_RAW__));
delete globalThis.__NANGO_INPUTS_RAW__;
const __mod = (() => {
${transformed}
})();
Promise.resolve()
  .then(() => __mod.run(__inputs, __nango))
  .then((res) => __nango_done(true, res))
  .catch((err) => __nango_done(false, err && err.message ? String(err.message) : String(err)));
`;

    const evalRes = vm.evalCode(harness, "codeflow.js");
    if (evalRes.error) {
      const errObj = vm.dump(evalRes.error) as { message?: string; name?: string } | string;
      evalRes.error.dispose();
      if (abortCtrl.signal.aborted) {
        throw new NangoError(
          abortCtrl.signal.reason === "timeout" ? "INTERNAL" : "ABORTED",
          abortCtrl.signal.reason === "timeout"
            ? `Codeflow timed out after ${timeoutMs}ms`
            : "Codeflow execution aborted.",
        );
      }
      const msg =
        typeof errObj === "object" && errObj?.message
          ? `${errObj.name ?? "Error"}: ${errObj.message}`
          : String(errObj);
      throw new NangoError("INTERNAL", msg);
    }
    evalRes.value.dispose();

    const pumpJobs = () => {
      while (true) {
        const jobRes = runtime.executePendingJobs();
        if (jobRes.error) {
          const errVal = vm.dump(jobRes.error);
          jobRes.error.dispose();
          if (Date.now() > deadline || abortCtrl.signal.reason === "timeout") {
            throw new NangoError("INTERNAL", `Codeflow timed out after ${timeoutMs}ms`);
          }
          if (abortCtrl.signal.aborted) {
            throw new NangoError("ABORTED", "Codeflow execution aborted.");
          }
          throw new NangoError("INTERNAL", `QuickJS job error: ${String(errVal)}`);
        }
        if (jobRes.value === 0) break;
      }
    };

    const injectJsonToVm = (value: unknown) => {
      const raw = vm.newString(JSON.stringify(value ?? null));
      vm.setProp(vm.global, "__NANGO_RES_TMP__", raw);
      raw.dispose();
      const parsed = vm.evalCode("JSON.parse(__NANGO_RES_TMP__)");
      const del = vm.evalCode("delete globalThis.__NANGO_RES_TMP__;");
      if (!del.error) del.value.dispose();
      else del.error.dispose();
      if (parsed.error) {
        const e = vm.dump(parsed.error);
        parsed.error.dispose();
        throw new NangoError("INTERNAL", `Bridge deserialization failed: ${String(e)}`);
      }
      return parsed.value;
    };

    // Host event pump: resolve settled async bridges and execute QuickJS microtasks until completion.
    while (!root.settled) {
      while (settledQueue.length > 0) {
        const item = settledQueue.shift()!;
        pendingDeferreds.delete(item.deferred);
        if (item.ok) {
          const handle = injectJsonToVm(item.value);
          item.deferred.resolve(handle);
          handle.dispose();
        } else {
          const errHandle = vm.newError(String(item.value));
          item.deferred.reject(errHandle);
          errHandle.dispose();
        }
      }

      pumpJobs();
      if (root.settled) break;

      if (abortCtrl.signal.aborted) {
        throw new NangoError(
          abortCtrl.signal.reason === "timeout" ? "INTERNAL" : "ABORTED",
          abortCtrl.signal.reason === "timeout"
            ? `Codeflow timed out after ${timeoutMs}ms`
            : "Codeflow execution aborted.",
        );
      }

      if (pendingDeferreds.size === 0 && settledQueue.length === 0) {
        throw new NangoError("INTERNAL", "Codeflow run() promise did not settle.");
      }

      await new Promise<void>((resolve) => {
        if (settledQueue.length > 0 || root.settled || abortCtrl.signal.aborted) {
          resolve();
          return;
        }
        const onAbortWait = () => {
          wakeHost = null;
          resolve();
        };
        wakeHost = () => {
          abortCtrl.signal.removeEventListener("abort", onAbortWait);
          resolve();
        };
        abortCtrl.signal.addEventListener("abort", onAbortWait, { once: true });
      });
    }

    if (!root.ok) {
      if (Date.now() > deadline || abortCtrl.signal.reason === "timeout") {
        throw new NangoError("INTERNAL", `Codeflow timed out after ${timeoutMs}ms`);
      }
      if (abortCtrl.signal.aborted) {
        throw new NangoError("ABORTED", "Codeflow execution aborted.");
      }
      throw new NangoError("INTERNAL", String(root.payload ?? "Codeflow execution failed."));
    }
    if (!root.payload || typeof root.payload !== "object" || Array.isArray(root.payload)) {
      throw new NangoError("INVALID_STATE", "Codeflow run() must return a plain results object.");
    }

    return {
      results: root.payload as Record<string, unknown>,
      steps,
      logs,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timeoutTimer);
    opts.signal?.removeEventListener("abort", onExternalAbort);
    for (const d of pendingDeferreds) {
      d.dispose();
    }
    pendingDeferreds.clear();
    while (settledQueue.length > 0) {
      settledQueue.shift()!.deferred.dispose();
    }
    vm.dispose();
    runtime.dispose();
  }
}
