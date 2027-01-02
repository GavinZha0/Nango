// Pyodide WASM Sandbox adapter: Node 26 --permission worker, IPC Parquet MEMFS, RSS & timeout guards.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { killProcessTree } from "@nango/kernel";
import { DEFAULT_USER_ID, NangoError } from "@nango/shared";
import { scanPythonCode } from "../static-scan.js";
import {
  maskSandboxOutput,
  truncateSandboxStream,
  type ISandboxAdapter,
  type SandboxInput,
  type SandboxOutput,
  type SandboxRawOutput,
  type SandboxTermination,
} from "../types.js";
import type { PyodideRuntimeManager } from "./runtime-manager.js";

const SAFE_DATASET_NAME = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const MAX_TOTAL_DATASET_BYTES = 128 * 1024 * 1024;

function collectFilesRecursive(
  dir: string,
  baseDir: string,
  out: Array<{ relPath: string; base64: string }>,
  budget: { remaining: number },
): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(abs, baseDir, out, budget);
    } else if (entry.isFile()) {
      const size = statSync(abs).size;
      if (size > budget.remaining) {
        throw new NangoError(
          "INVALID_STATE",
          `Declared datasets exceed ${Math.round(MAX_TOTAL_DATASET_BYTES / (1024 * 1024))} MB WASM IPC limit.`,
        );
      }
      budget.remaining -= size;
      const relPath = abs.slice(baseDir.length + 1).replace(/\\/g, "/");
      out.push({ relPath, base64: readFileSync(abs).toString("base64") });
    }
  }
}

export interface PyodideSandboxAdapterOptions {
  dataDir: string;
  spaceDir: string;
  runtimeManager: PyodideRuntimeManager;
  defaultTimeoutMs?: () => number;
  defaultMaxRssMb?: () => number;
}

export class PyodideSandboxAdapter implements ISandboxAdapter {
  readonly mode = "wasm" as const;
  private readonly opts: PyodideSandboxAdapterOptions;
  private readonly workerPath: string;

  constructor(opts: PyodideSandboxAdapterOptions) {
    this.opts = opts;
    this.workerPath = join(dirname(fileURLToPath(import.meta.url)), "wasm-worker.mjs");
  }

  isAvailable(): boolean {
    return existsSync(this.workerPath);
  }

  private loadDeclaredDatasets(
    names: readonly string[],
    mounts: Record<string, string> | undefined,
    userId: string,
  ): Array<{ name: string; files: Array<{ relPath: string; base64: string }> }> {
    const safeUser = userId.replace(/[^a-zA-Z0-9_-]/g, "_") || DEFAULT_USER_ID;
    const budget = { remaining: MAX_TOTAL_DATASET_BYTES };
    const result: Array<{ name: string; files: Array<{ relPath: string; base64: string }> }> = [];

    const dirs: Array<[string, string]> = names.map((name) => [
      name,
      join(this.opts.dataDir, "cache", "datasource", "slots", safeUser, name),
    ]);
    for (const [alias, dir] of Object.entries(mounts ?? {})) {
      dirs.push([alias, dir]);
    }

    for (const [name, dir] of dirs) {
      if (!SAFE_DATASET_NAME.test(name)) {
        throw new NangoError("INVALID_STATE", `Invalid dataset name '${name}'.`);
      }
      if (!existsSync(dir)) {
        throw new NangoError(
          "NOT_FOUND",
          `Dataset '${name}' not found in cache. Extract it via extract_dataset_by_sql first.`,
        );
      }
      const files: Array<{ relPath: string; base64: string }> = [];
      collectFilesRecursive(dir, dir, files, budget);
      result.push({ name, files });
    }
    return result;
  }

  async run(input: SandboxInput): Promise<SandboxOutput> {
    const scan = scanPythonCode(input.code);
    if (!scan.ok) {
      throw new NangoError(
        "POLICY_DENIED",
        scan.reason ?? "Python script blocked by sandbox policy.",
      );
    }

    const startedAt = Date.now();
    const timeoutMs = input.timeoutMs ?? this.opts.defaultTimeoutMs?.() ?? 60_000;
    const maxRssBytes = (input.maxMemoryMb ?? this.opts.defaultMaxRssMb?.() ?? 2048) * 1024 * 1024;
    const userId = input.userId ?? DEFAULT_USER_ID;

    const hasDatasets =
      (input.datasets && input.datasets.length > 0) ||
      (input.datasetMounts && Object.keys(input.datasetMounts).length > 0);
    const datasets = hasDatasets
      ? this.loadDeclaredDatasets(input.datasets ?? [], input.datasetMounts, userId)
      : [];
    const inputFiles = Object.entries(input.inputFiles ?? {}).map(([relPath, buf]) => ({
      relPath,
      base64: buf.toString("base64"),
    }));

    const packages = await this.opts.runtimeManager.ensurePackagesForCode(input.code);
    const runtimeDir = this.opts.runtimeManager.runtimeDir;
    const workerDir = dirname(this.workerPath);
    const sensitiveRoots = [this.opts.dataDir, this.opts.spaceDir, runtimeDir, workerDir];

    return await new Promise<SandboxOutput>((resolve) => {
      const child = spawn(
        process.execPath,
        [
          "--permission",
          `--allow-fs-read=${runtimeDir}`,
          `--allow-fs-read=${workerDir}`,
          this.workerPath,
        ],
        {
          env: { NODE_ENV: "production" },
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        },
      );

      let settled = false;
      let termination: SandboxTermination | undefined;
      let rawStdout = "";
      let rawStderr = "";
      let emittedValues: Record<string, unknown> | undefined;
      let rawOutputs: SandboxRawOutput[] | undefined;
      let childErr = "";

      const finish = (exitCode: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.signal?.removeEventListener("abort", onAbort);
        const out = truncateSandboxStream(maskSandboxOutput(rawStdout, sensitiveRoots));
        const err = truncateSandboxStream(maskSandboxOutput(rawStderr || childErr, sensitiveRoots));
        resolve({
          stdout: out.text,
          stderr: err.text,
          exitCode,
          durationMs: Date.now() - startedAt,
          truncated: out.truncated || err.truncated,
          ...(termination ? { termination } : {}),
          ...(emittedValues ? { emittedValues } : {}),
          ...(rawOutputs ? { rawOutputs } : {}),
        });
      };

      const terminate = (reason: SandboxTermination, code: number) => {
        if (settled) return;
        termination = reason;
        if (child.pid) killProcessTree(child.pid);
        finish(code);
      };

      const onAbort = () => terminate("abort", 130);
      if (input.signal?.aborted) {
        terminate("abort", 130);
        return;
      }
      input.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => terminate("timeout", 124), timeoutMs);

      child.stderr?.on("data", (chunk: Buffer) => {
        childErr += chunk.toString("utf8");
      });

      child.on("message", (msg: unknown) => {
        if (!msg || typeof msg !== "object") return;
        const payload = msg as Record<string, unknown>;
        if (payload.type === "rss" && typeof payload.rssBytes === "number") {
          if (payload.rssBytes > maxRssBytes) {
            rawStderr += `\nSandbox exceeded memory limit (${Math.round(maxRssBytes / (1024 * 1024))} MB).`;
            terminate("oom", 137);
          }
          return;
        }
        if (payload.type === "done") {
          rawStdout = String(payload.stdout ?? "");
          rawStderr = String(payload.stderr ?? "");
          if (payload.emittedValues && typeof payload.emittedValues === "object") {
            emittedValues = payload.emittedValues as Record<string, unknown>;
          }
          if (Array.isArray(payload.rawOutputs) && payload.rawOutputs.length > 0) {
            rawOutputs = payload.rawOutputs as SandboxRawOutput[];
          }
          finish(typeof payload.exitCode === "number" ? payload.exitCode : 0);
        }
      });

      child.once("exit", (code) => {
        if (!settled) finish(code ?? 1);
      });
      child.once("error", (err) => {
        rawStderr += err.message;
        finish(1);
      });

      child.send({
        runtimeDir,
        code: input.code,
        params: input.params ?? {},
        packages,
        datasets,
        inputFiles,
      });
    });
  }
}
