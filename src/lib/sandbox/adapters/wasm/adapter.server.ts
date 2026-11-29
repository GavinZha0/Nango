/**
 * WasmSandboxAdapter — Isolated Pyodide WebAssembly Python Sandbox.
 *
 * Runs each Python execution in a fresh ephemeral Node 24 child process guarded
 * by `--permission` (read-only access strictly scoped to the Pyodide runtime
 * dir and worker script; zero write access, no child_process, no addons, no
 * host env). Parquet datasets are read by the trusted host process and sent
 * into Pyodide's in-memory MEMFS via IPC.
 *
 * See docs/sandbox.md.
 */

import "server-only";

import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { getConfigMs, getConfigNumber } from "@/lib/config";
import { killProcessTree } from "@/lib/mcp/stdio-spawn.server";
import { processStderr, processStdout } from "../../output";
import { buildMapping, resolveDatasetHostDir } from "../../path-mapper";
import type {
  ISandboxAdapter,
  SandboxBackend,
  SandboxInput,
  SandboxOutput,
} from "../../types";
import {
  ensureCoreRuntime,
  ensurePackagesForCode,
  isCoreRuntimeReady,
  isWasmAutoDownloadEnabled,
  resolveWasmRuntimeDir,
} from "./runtime-manager.server";

const DEFAULT_TIMEOUT_S = 60;
const DEFAULT_MAX_RSS_MB = 1024;
const MAX_DATASET_TOTAL_BYTES = 128 * 1024 * 1024;
const WORKER_REL_PATH = path.join(
  "src",
  "lib",
  "sandbox",
  "adapters",
  "wasm",
  "wasm-worker.mjs",
);

interface SerializedDataset {
  name: string;
  files: Array<{ relPath: string; base64: string }>;
}

function resolveWorkerScriptPath(): string {
  const candidate = path.join(process.cwd(), WORKER_REL_PATH);
  if (fs.existsSync(candidate)) {
    return fs.realpathSync(candidate);
  }
  throw new Error(
    `WASM sandbox worker script not found at "${candidate}".`,
  );
}

function resolveNodeExecutable(): string {
  const bundled = process.env.NANGO_BUNDLED_NODE_EXE?.trim();
  if (bundled && fs.existsSync(bundled)) {
    return bundled;
  }
  return process.execPath;
}

function detectRequestedLanguage(input: SandboxInput): "python3" | "javascript" | "bash" {
  if (input.language === "javascript") return "javascript";
  if (input.language === "python3") return "python3";
  const cmd = (input.command[0] ?? "").toLowerCase();
  if (cmd.includes("node") || cmd.includes("js")) return "javascript";
  if (cmd === "bash" || cmd === "sh" || cmd.endsWith("/bash") || cmd.endsWith("/sh")) {
    return "bash";
  }
  return "python3";
}

async function collectDatasetBuffers(
  datasetNames: readonly string[],
): Promise<SerializedDataset[]> {
  const out: SerializedDataset[] = [];
  let totalBytes = 0;

  for (const name of datasetNames) {
    const hostDir = resolveDatasetHostDir(name);
    if (!fs.existsSync(hostDir)) continue;

    const files: Array<{ relPath: string; base64: string }> = [];

    const walk = async (absDir: string, relPrefix: string) => {
      const entries = await fsp.readdir(absDir, { withFileTypes: true });
      for (const entry of entries) {
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const abs = path.join(absDir, entry.name);
        if (entry.isDirectory()) {
          await walk(abs, rel);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".parquet")) {
          const stat = await fsp.stat(abs);
          totalBytes += stat.size;
          if (totalBytes > MAX_DATASET_TOTAL_BYTES) {
            throw new Error(
              `Mounted datasets exceed the ${Math.round(MAX_DATASET_TOTAL_BYTES / 1024 / 1024)} MB WASM memory transfer limit.`,
            );
          }
          const buf = await fsp.readFile(abs);
          files.push({ relPath: rel, base64: buf.toString("base64") });
        }
      }
    };

    await walk(hostDir, "");
    out.push({ name, files });
  }

  return out;
}

export class WasmSandboxAdapter implements ISandboxAdapter {
  readonly backend: SandboxBackend = "wasm";
  readonly displayName = "WASM Sandbox (Pyodide)";

  async isAvailable(): Promise<boolean> {
    try {
      resolveWorkerScriptPath();
    } catch {
      return false;
    }
    return isCoreRuntimeReady() || isWasmAutoDownloadEnabled();
  }

  async run(input: SandboxInput): Promise<SandboxOutput> {
    const startedAt = Date.now();
    const mapping = buildMapping("/work", input.datasets ?? []);

    const lang = detectRequestedLanguage(input);
    if (lang !== "python3") {
      return {
        stdout: "",
        stderr: processStderr(
          `WASM sandbox (Pyodide) supports Python only (requested: ${lang}). Switch \`sandbox.mode\` to "service" in Admin → Config to run ${lang} scripts.`,
          mapping,
        ),
        exitCode: 1,
        durationMs: Date.now() - startedAt,
      };
    }

    let code = input.stdin ?? "";
    if (!code && input.inputFiles) {
      for (const [filename, buf] of Object.entries(input.inputFiles)) {
        if (filename.endsWith(".py")) {
          code = buf.toString("utf-8");
          break;
        }
      }
    }
    if (!code) {
      code = "# Empty execution script\n";
    }

    const timeoutMs =
      input.timeoutMs ?? getConfigMs("sandbox.timeout", DEFAULT_TIMEOUT_S);
    const maxRssMb = Math.max(
      256,
      Math.floor(
        input.maxMemoryMb ??
          getConfigNumber("sandbox.wasm.max_rss_mb", DEFAULT_MAX_RSS_MB),
      ),
    );
    const maxRssBytes = maxRssMb * 1024 * 1024;
    const v8OldSpaceMb = Math.min(512, Math.max(256, Math.floor(maxRssMb / 2)));

    // Ensure core runtime & any imported scientific packages exist locally BEFORE
    // spawning the isolated worker (all downloads happen in the trusted host).
    const runtimeDir = fs.realpathSync(await ensureCoreRuntime());
    const packages = await ensurePackagesForCode(code, runtimeDir);
    const datasets = await collectDatasetBuffers(input.datasets ?? []);
    const inputFiles = Object.entries(input.inputFiles ?? {}).map(
      ([relPath, buf]) => ({
        relPath,
        base64: buf.toString("base64"),
      }),
    );

    const workerScript = resolveWorkerScriptPath();
    const workerDir = path.dirname(workerScript);
    const nodeExe = resolveNodeExecutable();

    // SECURITY: Node 24 `--permission` hard-blocks all host FS reads outside
    // `runtimeDir` & `workerDir`, all FS writes, child_process, worker_threads,
    // native addons, and `process.binding` — even if Python escapes via `js`.
    const nodeArgs = [
      "--permission",
      `--allow-fs-read=${runtimeDir}`,
      `--allow-fs-read=${workerDir}`,
      `--max-old-space-size=${v8OldSpaceMb}`,
      workerScript,
    ];

    const execStartedAt = Date.now();
    return new Promise<SandboxOutput>((resolve) => {
      let settled = false;
      let termination: SandboxOutput["termination"];
      let rawStderr = "";
      let rawStdout = "";

      const child = spawn(nodeExe, nodeArgs, {
        env: {
          NODE_ENV: "production",
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        windowsHide: true,
      });

      const finish = (
        exitCode: number,
        stdoutText: string,
        stderrText: string,
        term?: SandboxOutput["termination"],
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        if (input.signal && onAbort) {
          input.signal.removeEventListener("abort", onAbort);
        }
        resolve({
          stdout: processStdout(stdoutText, mapping),
          stderr: processStderr(stderrText, mapping),
          exitCode,
          durationMs: Date.now() - startedAt,
          ...(term ? { termination: term } : {}),
        });
      };

      const terminateWorker = (
        reason: NonNullable<SandboxOutput["termination"]>,
        exitCode: number,
        msg: string,
      ) => {
        if (settled) return;
        termination = reason;
        const pid = child.pid;
        if (typeof pid === "number" && pid > 0) {
          void killProcessTree(pid).catch(() => {});
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore already-exited worker.
          }
        }
        finish(exitCode, rawStdout, [rawStderr, msg].filter(Boolean).join("\n"), reason);
      };

      // Full wall-clock timeout covering worker boot + Pyodide init + package load + execution.
      const remainingTimeoutMs = Math.max(
        1000,
        timeoutMs - (execStartedAt - startedAt),
      );
      const timeoutHandle = setTimeout(() => {
        terminateWorker(
          "timeout",
          124,
          `Execution timed out after ${Math.round(timeoutMs / 1000)}s.`,
        );
      }, remainingTimeoutMs);

      const onAbort = () => {
        terminateWorker("abort", 130, "Execution aborted by caller.");
      };
      if (input.signal) {
        if (input.signal.aborted) {
          onAbort();
          return;
        }
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      child.stdout?.on("data", (chunk: Buffer) => {
        rawStdout += chunk.toString("utf-8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        rawStderr += chunk.toString("utf-8");
      });

      child.on("message", (msg: unknown) => {
        if (!msg || typeof msg !== "object") return;
        const m = msg as {
          type?: string;
          rssBytes?: number;
          exitCode?: number;
          stdout?: string;
          stderr?: string;
        };
        if (m.type === "rss" && typeof m.rssBytes === "number") {
          if (m.rssBytes > maxRssBytes) {
            terminateWorker(
              "oom",
              137,
              `WASM worker exceeded soft RSS memory limit (${maxRssMb} MB).`,
            );
          }
          return;
        }
        if (m.type === "result") {
          finish(m.exitCode ?? 1, m.stdout ?? "", m.stderr ?? "");
        }
      });

      child.on("error", (err) => {
        finish(1, rawStdout, `Failed to spawn WASM worker: ${err.message}`);
      });

      child.on("exit", (code, signal) => {
        if (settled) return;
        const isOom =
          rawStderr.includes("FATAL ERROR") &&
          rawStderr.toLowerCase().includes("heap");
        if (isOom) {
          finish(137, rawStdout, rawStderr || "Out of memory.", "oom");
          return;
        }
        finish(
          code ?? 1,
          rawStdout,
          rawStderr ||
            (signal
              ? `WASM worker terminated by signal ${signal}.`
              : "WASM worker exited unexpectedly."),
          termination ?? (signal ? "signal" : undefined),
        );
      });

      // Kick off the single execution job over IPC.
      child.send({
        runtimeDir,
        code,
        env: input.env ?? {},
        packages,
        datasets,
        inputFiles,
      });
    });
  }
}

export { resolveWasmRuntimeDir };
