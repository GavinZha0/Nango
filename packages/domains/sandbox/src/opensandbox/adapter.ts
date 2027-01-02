// OpenSandbox Code-Interpreter adapter: per-session container reuse, Python & JS, dynamic pip install.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ConnectionConfig, Sandbox, type Execution } from "@alibaba-group/opensandbox";
import { CodeInterpreter, type CodeContext } from "@alibaba-group/opensandbox-code-interpreter";
import { DEFAULT_USER_ID, NangoError } from "@nango/shared";
import {
  buildPythonBridgePreamble,
  PYTHON_CAPTURE_OPEN_FIGS,
  PYTHON_READ_BRIDGE_STATE,
} from "../python-bridge.mjs";
import {
  maskSandboxOutput,
  truncateSandboxStream,
  type ISandboxAdapter,
  type SandboxInput,
  type SandboxLanguage,
  type SandboxOutput,
  type SandboxRawOutput,
  type SandboxStatus,
} from "../types.js";

const SAFE_DATASET_NAME = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const SAFE_PKG_SPEC = /^[A-Za-z0-9][A-Za-z0-9._\-[\],=<>!~]{0,127}$/;

export interface OpenSandboxSessionHandle {
  readonly id: string;
  createContext(language: "python" | "javascript"): Promise<CodeContext>;
  runCode(code: string, opts: { context: CodeContext; signal?: AbortSignal }): Promise<Execution>;
  runCommand(
    command: string,
    signal?: AbortSignal,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  writeFiles(entries: Array<{ path: string; data: Uint8Array | string }>): Promise<void>;
  renew(ttlSec: number): Promise<void>;
  kill(): Promise<void>;
  close(): Promise<void>;
}

export interface OpenSandboxAdapterOptions {
  dataDir: string;
  spaceDir: string;
  getServerUrl: () => string;
  getImage?: () => string;
  getApiKey?: () => string | undefined;
  getTtlMin?: () => number;
  defaultTimeoutMs?: () => number;
  createSessionHandle?: (opts: {
    serverUrl: string;
    image: string;
    apiKey?: string;
    ttlSec: number;
    signal?: AbortSignal;
  }) => Promise<OpenSandboxSessionHandle>;
}

interface PooledSession {
  handle: OpenSandboxSessionHandle;
  contexts: Map<string, CodeContext>;
  installedPackages: Set<string>;
  uploadedDatasets: Map<string, string>;
  workDirReady: boolean;
  pythonExecutable?: string;
}

function collectDatasetFiles(
  dir: string,
  baseDir: string,
  out: Array<{ relPath: string; data: Buffer }>,
): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectDatasetFiles(abs, baseDir, out);
    } else if (entry.isFile()) {
      const relPath = abs.slice(baseDir.length + 1).replace(/\\/g, "/");
      out.push({ relPath, data: readFileSync(abs) });
    }
  }
}

async function defaultCreateSessionHandle(opts: {
  serverUrl: string;
  image: string;
  apiKey?: string;
  ttlSec: number;
  signal?: AbortSignal;
}): Promise<OpenSandboxSessionHandle> {
  const connectionConfig = new ConnectionConfig({
    domain: opts.serverUrl,
    ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
  });
  // Open network by default (no restrictive networkPolicy) so dynamic pip install works.
  // QUIRK: Sandbox.create() defaults entrypoint to `tail -f /dev/null` when omitted, so
  // code-interpreter.sh must be passed explicitly to start the Jupyter/execd runtime.
  const sandbox = await Sandbox.create({
    connectionConfig,
    image: opts.image,
    entrypoint: ["/opt/code-interpreter/code-interpreter.sh"],
    timeoutSeconds: opts.ttlSec,
    signal: opts.signal,
  });
  const ci = await CodeInterpreter.create(sandbox, { signal: opts.signal });

  return {
    id: sandbox.id,
    createContext: (lang) => ci.codes.createContext(lang),
    runCode: (code, runOpts) =>
      ci.codes.run(code, { context: runOpts.context, signal: runOpts.signal }),
    runCommand: async (command) => {
      const res = await ci.commands.run(command);
      const stdout = res.logs.stdout.map((m) => m.text).join("");
      const stderr = res.logs.stderr.map((m) => m.text).join("");
      const exitCode = res.error ? (res.error.exitCode ?? 1) : 0;
      return { stdout, stderr, exitCode };
    },
    writeFiles: async (entries) => {
      await ci.files.writeFiles(entries);
    },
    renew: async (ttlSec) => {
      await sandbox.renew(ttlSec);
    },
    kill: async () => {
      await sandbox.kill();
    },
    close: async () => {
      await sandbox.close();
    },
  };
}

function formatExecutionOutput(exec: Execution): {
  stdout: string;
  stderr: string;
  exitCode: number;
} {
  const outParts = exec.logs.stdout.map((m) => m.text);
  for (const r of exec.result) {
    if (r.text) outParts.push(r.text);
  }
  const errParts = exec.logs.stderr.map((m) => m.text);
  if (exec.error) {
    const header = `${exec.error.name}: ${exec.error.value}`;
    const tb = exec.error.traceback?.length ? `\n${exec.error.traceback.join("\n")}` : "";
    errParts.push(`${header}${tb}`);
  }
  const exitCode = exec.error ? (exec.error.exitCode ?? 1) : (exec.exitCode ?? 0);
  return {
    stdout: outParts.join(""),
    stderr: errParts.join(""),
    exitCode,
  };
}

export class OpenSandboxAdapter implements ISandboxAdapter {
  readonly mode = "opensandbox" as const;
  private readonly opts: OpenSandboxAdapterOptions;
  private readonly sessions = new Map<string, PooledSession>();
  private readonly pending = new Map<string, Promise<PooledSession>>();

  constructor(opts: OpenSandboxAdapterOptions) {
    this.opts = opts;
  }

  isAvailable(): boolean {
    return Boolean(this.opts.getServerUrl().trim());
  }

  getStatus(): SandboxStatus {
    return {
      mode: "opensandbox",
      ready: this.isAvailable(),
      endpoint: this.opts.getServerUrl().trim(),
      image: this.opts.getImage?.().trim() || "opensandbox/code-interpreter:latest",
      activeSessions: this.sessions.size,
      cachedPackages: [],
    };
  }

  async closeAll(): Promise<void> {
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(
      entries.map(async (entry) => {
        await entry.handle.kill().catch(() => {});
        await entry.handle.close().catch(() => {});
      }),
    );
  }

  private async evictSession(key: string): Promise<void> {
    const existing = this.sessions.get(key);
    if (!existing) return;
    this.sessions.delete(key);
    await existing.handle.kill().catch(() => {});
    await existing.handle.close().catch(() => {});
  }

  private resolveTtlSec(): number {
    const mins = this.opts.getTtlMin?.() ?? 60;
    return Math.max(1, Math.min(480, Math.round(mins))) * 60;
  }

  private async acquireSession(key: string, signal?: AbortSignal): Promise<PooledSession> {
    const existing = this.sessions.get(key);
    if (existing) {
      void existing.handle.renew(this.resolveTtlSec()).catch(() => {});
      return existing;
    }

    const inflight = this.pending.get(key);
    if (inflight) return inflight;

    const serverUrl = this.opts.getServerUrl().trim();
    if (!serverUrl) {
      throw new NangoError("INVALID_STATE", "OpenSandbox server URL is not configured.");
    }
    const image = this.opts.getImage?.().trim() || "opensandbox/code-interpreter:latest";
    const apiKey = this.opts.getApiKey?.()?.trim() || undefined;
    const ttlSec = this.resolveTtlSec();
    const creator = this.opts.createSessionHandle ?? defaultCreateSessionHandle;

    const p = creator({ serverUrl, image, apiKey, ttlSec, signal })
      .then((handle): PooledSession => {
        const pooled: PooledSession = {
          handle,
          contexts: new Map(),
          installedPackages: new Set(),
          uploadedDatasets: new Map(),
          workDirReady: false,
        };
        this.sessions.set(key, pooled);
        return pooled;
      })
      .finally(() => {
        this.pending.delete(key);
      });

    this.pending.set(key, p);
    return p;
  }

  private async ensureContext(
    session: PooledSession,
    sessionKey: string,
    lang: SandboxLanguage,
  ): Promise<CodeContext> {
    const ctxKey = `${sessionKey}:${lang}`;
    const existing = session.contexts.get(ctxKey);
    if (existing) return existing;
    const created = await session.handle.createContext(lang);
    session.contexts.set(ctxKey, created);
    return created;
  }

  private async uploadInputs(
    session: PooledSession,
    input: SandboxInput,
    userId: string,
    sessionWorkDir: string,
  ): Promise<void> {
    const entries: Array<{ path: string; data: Uint8Array | string }> = [];
    const safeUser = userId.replace(/[^a-zA-Z0-9_-]/g, "_") || DEFAULT_USER_ID;

    const datasetDirs: Array<[string, string]> = (input.datasets ?? []).map((name) => [
      name,
      join(this.opts.dataDir, "cache", "datasource", "slots", safeUser, name),
    ]);
    for (const [alias, dir] of Object.entries(input.datasetMounts ?? {})) {
      datasetDirs.push([alias, dir]);
    }

    for (const [name, slotDir] of datasetDirs) {
      if (!SAFE_DATASET_NAME.test(name)) {
        throw new NangoError("INVALID_STATE", `Invalid dataset name '${name}'.`);
      }
      if (!existsSync(slotDir)) {
        throw new NangoError(
          "NOT_FOUND",
          `Dataset '${name}' not found in cache. Extract it via extract_dataset_by_sql first.`,
        );
      }
      const metaFile = join(slotDir, "meta.json");
      const metaSig = existsSync(metaFile) ? readFileSync(metaFile, "utf8") : "";
      if (metaSig && session.uploadedDatasets.get(name) === metaSig) continue;

      const files: Array<{ relPath: string; data: Buffer }> = [];
      collectDatasetFiles(slotDir, slotDir, files);
      for (const f of files) {
        entries.push({ path: `/work/tmp/data/${name}/${f.relPath}`, data: f.data });
      }
      session.uploadedDatasets.set(name, metaSig || String(Date.now()));
    }

    for (const [relPath, buf] of Object.entries(input.inputFiles ?? {})) {
      const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!cleanRel || cleanRel.split("/").some((s) => s === ".." || s === "." || s === "")) {
        throw new NangoError("POLICY_DENIED", `Invalid sandbox input file path: '${relPath}'`);
      }
      entries.push({ path: `${sessionWorkDir}/${cleanRel}`, data: buf });
    }

    if (entries.length > 0) {
      await session.handle.writeFiles(entries);
    }
  }

  private async ensurePackages(
    session: PooledSession,
    context: CodeContext,
    packages: readonly string[] | undefined,
    lang: SandboxLanguage,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!packages?.length || lang !== "python") return;
    const toInstall: string[] = [];
    for (const raw of packages) {
      const pkg = raw.trim();
      if (!pkg) continue;
      if (!SAFE_PKG_SPEC.test(pkg)) {
        throw new NangoError("INVALID_STATE", `Invalid Python package specifier: '${pkg}'`);
      }
      if (!session.installedPackages.has(pkg)) toInstall.push(pkg);
    }
    if (toInstall.length === 0) return;

    if (!session.pythonExecutable) {
      const probe = await session.handle
        .runCode("import sys; sys.executable", { context, signal })
        .catch(() => null);
      const rawExe = probe?.result[0]?.text?.trim() ?? "";
      const unquoted =
        (rawExe.startsWith("'") && rawExe.endsWith("'")) ||
        (rawExe.startsWith('"') && rawExe.endsWith('"'))
          ? rawExe.slice(1, -1)
          : rawExe;
      session.pythonExecutable = unquoted.replace(/'/g, "") || "python3";
    }

    const pyExe = session.pythonExecutable;
    const quoted = toInstall.map((p) => `'${p}'`).join(" ");
    const pipFallback = `'${pyExe}' -m pip install --break-system-packages -q ${quoted}`;
    const installCmd = `if command -v uv >/dev/null 2>&1; then uv pip install --python '${pyExe}' --break-system-packages -q ${quoted} || ${pipFallback}; else ${pipFallback}; fi`;
    const res = await session.handle.runCommand(installCmd, signal);
    if (res.exitCode !== 0) {
      throw new NangoError(
        "UPSTREAM_ERROR",
        `Failed to install Python packages (${toInstall.join(", ")}): ${res.stderr || res.stdout}`,
      );
    }
    for (const pkg of toInstall) session.installedPackages.add(pkg);
  }

  async run(input: SandboxInput): Promise<SandboxOutput> {
    if (!input.code.trim()) {
      throw new NangoError("INVALID_STATE", "Code is empty.");
    }
    const startedAt = Date.now();
    const lang: SandboxLanguage = input.language === "javascript" ? "javascript" : "python";
    const userId = input.userId ?? DEFAULT_USER_ID;
    const safeUser = userId.replace(/[^a-zA-Z0-9_-]/g, "_") || DEFAULT_USER_ID;
    const sessionKey = input.sessionId?.trim().replace(/[^a-zA-Z0-9_-]/g, "_") || safeUser;
    const sessionWorkDir = `/work/sessions/${sessionKey}`;
    const timeoutMs = input.timeoutMs ?? this.opts.defaultTimeoutMs?.() ?? 60_000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = input.signal
      ? AbortSignal.any([input.signal, timeoutSignal])
      : timeoutSignal;

    const executeInSession = async (session: PooledSession): Promise<SandboxOutput> => {
      if (!session.workDirReady) {
        await session.handle.runCommand("mkdir -p /work/tmp/data /work/sessions", combinedSignal);
        session.workDirReady = true;
      }
      await this.uploadInputs(session, input, userId, sessionWorkDir);
      const context = await this.ensureContext(session, sessionKey, lang);
      await this.ensurePackages(session, context, input.packages, lang, combinedSignal);

      const paramsJson = JSON.stringify(input.params ?? {});
      if (lang === "python") {
        await session.handle.runCode(
          buildPythonBridgePreamble(paramsJson, {
            workDir: sessionWorkDir,
            dataDir: "/work/tmp/data",
          }),
          {
            context,
            signal: combinedSignal,
          },
        );
      } else {
        const preamble = [
          `try { require('node:fs').mkdirSync(${JSON.stringify(sessionWorkDir)}, { recursive: true }); process.chdir(${JSON.stringify(sessionWorkDir)}); } catch {}`,
          "globalThis.DATA_DIR = '/work/tmp/data';",
          `globalThis.params = JSON.parse(${JSON.stringify(paramsJson)});`,
          "globalThis.__nango_emitted = {};",
          "globalThis.nango = {",
          "  datasetPath: (name) => `/work/tmp/data/${name}/part-001.parquet`,",
          "  emit: (values) => { if (values && typeof values === 'object') Object.assign(globalThis.__nango_emitted, values); },",
          "};",
        ].join("\n");
        await session.handle.runCode(preamble, { context, signal: combinedSignal });
      }

      const exec = await session.handle.runCode(input.code, { context, signal: combinedSignal });
      const formatted = formatExecutionOutput(exec);

      let emittedValues: Record<string, unknown> | undefined;
      let rawOutputs: SandboxRawOutput[] | undefined;
      if (formatted.exitCode === 0) {
        const readEmitCode =
          lang === "python"
            ? `${PYTHON_CAPTURE_OPEN_FIGS}\n${PYTHON_READ_BRIDGE_STATE}`
            : "JSON.stringify(globalThis.__nango_emitted || {})";
        const emitExec = await session.handle
          .runCode(readEmitCode, { context, signal: combinedSignal })
          .catch(() => null);
        const rawText = emitExec?.result[0]?.text?.trim();
        if (rawText) {
          try {
            // Jupyter Python repr wraps strings in single quotes; parse once or twice cleanly.
            const unquoted =
              rawText.startsWith("'") && rawText.endsWith("'")
                ? rawText.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, "\\")
                : rawText;
            const parsed = JSON.parse(unquoted);
            const obj = typeof parsed === "string" ? JSON.parse(parsed) : parsed;
            if (obj && typeof obj === "object") {
              if (lang === "python" && ("emitted" in obj || "outputs" in obj)) {
                const state = obj as { emitted?: unknown; outputs?: unknown };
                if (
                  state.emitted &&
                  typeof state.emitted === "object" &&
                  Object.keys(state.emitted as Record<string, unknown>).length > 0
                ) {
                  emittedValues = state.emitted as Record<string, unknown>;
                }
                if (Array.isArray(state.outputs) && state.outputs.length > 0) {
                  rawOutputs = state.outputs as SandboxRawOutput[];
                }
              } else if (Object.keys(obj as Record<string, unknown>).length > 0) {
                emittedValues = obj as Record<string, unknown>;
              }
            }
          } catch {
            // Ignore non-JSON emit output.
          }
        }
      }

      const sensitiveRoots = [this.opts.dataDir, this.opts.spaceDir];
      const out = truncateSandboxStream(maskSandboxOutput(formatted.stdout, sensitiveRoots));
      const err = truncateSandboxStream(maskSandboxOutput(formatted.stderr, sensitiveRoots));
      return {
        stdout: out.text,
        stderr: err.text,
        exitCode: formatted.exitCode,
        durationMs: Date.now() - startedAt,
        truncated: out.truncated || err.truncated,
        ...(emittedValues ? { emittedValues } : {}),
        ...(rawOutputs ? { rawOutputs } : {}),
      };
    };

    const hadCached = this.sessions.has(safeUser);
    try {
      const session = await this.acquireSession(safeUser, combinedSignal);
      return await executeInSession(session);
    } catch (err) {
      if (input.signal?.aborted) {
        return {
          stdout: "",
          stderr: "Sandbox execution aborted.",
          exitCode: 130,
          durationMs: Date.now() - startedAt,
          truncated: false,
          termination: "abort",
        };
      }
      if (timeoutSignal.aborted) {
        return {
          stdout: "",
          stderr: `OpenSandbox execution timed out after ${Math.round(timeoutMs / 1000)}s.`,
          exitCode: 124,
          durationMs: Date.now() - startedAt,
          truncated: false,
          termination: "timeout",
        };
      }
      // If a cached session expired or died remotely, evict and retry once with a fresh container.
      if (hadCached) {
        await this.evictSession(safeUser);
        const fresh = await this.acquireSession(safeUser, combinedSignal);
        return await executeInSession(fresh);
      }
      throw err;
    }
  }
}
