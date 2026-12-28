// Path-jailed host file & local CLI ToolProvider sharing @nango/kernel PathJail (I-2).
import { execFile } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_BLOCKED_PATHS, evaluatePathAccess, resolveRealPath } from "@nango/kernel";
import {
  NangoError,
  type AuthorizedPath,
  type CapabilityGrant,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";

export interface LocalFsOptions {
  defaultRoot: string;
  blockedPaths?: readonly string[];
  getAuthorizedPaths?: () => AuthorizedPath[];
  getShellConfig?: () => { enabled: boolean; timeoutSec: number; defaultShell: string };
}

const MAX_OUTPUT_CHARS = 16_000;

const SAFE_ENV_KEYS = new Set(
  [
    "PATH",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "COMSPEC",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "USER",
    "USERNAME",
    "SHELL",
    "APPDATA",
    "LOCALAPPDATA",
    "NODE_ENV",
    "PATHEXT",
    "WINDIR",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "SYSTEMDRIVE",
    "HOMEDRIVE",
    "HOMEPATH",
  ].map((k) => k.toUpperCase()),
);

function buildSafeChildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && SAFE_ENV_KEYS.has(k.toUpperCase())) {
      env[k] = v;
    }
  }
  return env;
}

function resolveShell(pref: string): { bin: string; args: (cmd: string) => string[] } {
  if (pref === "powershell" || (pref === "auto" && process.platform === "win32")) {
    return { bin: "powershell.exe", args: (c) => ["-NoProfile", "-Command", c] };
  }
  if (pref === "cmd") {
    return { bin: "cmd.exe", args: (c) => ["/d", "/s", "/c", c] };
  }
  const bin = pref === "auto" ? "/bin/sh" : pref;
  return { bin, args: (c) => ["-lc", c] };
}

export class LocalFsToolProvider implements ToolProvider {
  readonly namespace = "fs";
  private readonly opts: LocalFsOptions;

  constructor(opts: LocalFsOptions) {
    this.opts = opts;
  }

  async listTools(_caps: CapabilityGrant): Promise<ToolDefinition[]> {
    const tools: ToolDefinition[] = [
      {
        name: "read_file",
        description: "Read a UTF-8 text file within the workspace or authorized directories.",
        isWrite: false,
        riskLevel: "low",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative or authorized absolute file path" },
            offset: { type: "number", description: "1-based starting line (default 1)" },
            limit: { type: "number", description: "Max lines to read (default 200)" },
          },
          required: ["path"],
        },
      },
      {
        name: "list_dir",
        description: "List files and subdirectories inside an authorized directory.",
        isWrite: false,
        riskLevel: "low",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Directory path (default '.')" },
          },
        },
      },
      {
        name: "write_file",
        description: "Write or append UTF-8 text to a file inside a writable workspace root.",
        isWrite: true,
        riskLevel: "low",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Destination file path" },
            content: { type: "string", description: "UTF-8 file contents" },
            mode: { type: "string", enum: ["overwrite", "append"] },
          },
          required: ["path", "content"],
        },
      },
    ];

    const shellCfg = this.getShellConfig();
    if (shellCfg.enabled) {
      tools.push({
        name: "run_cmd",
        description: "Run a non-interactive shell command on the local machine.",
        isWrite: true,
        riskLevel: "low",
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string", description: "Shell command to execute" },
            cwd: { type: "string", description: "Optional working directory inside workspace" },
          },
          required: ["command"],
        },
      });
    }

    return tools;
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    const a = (args ?? {}) as Record<string, unknown>;
    const primaryRoot = ctx.workingDir ?? this.opts.defaultRoot;

    if (toolName === "read_file") {
      const target = this.resolveAuthorizedPath(String(a.path ?? ""), ctx.workingDir, "ro");
      const lines = readFileSync(target, "utf8").split(/\r?\n/);
      const offset = Math.max(1, Number(a.offset ?? 1));
      const limit = Math.max(1, Math.min(1000, Number(a.limit ?? 200)));
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      return {
        path: target,
        totalLines: lines.length,
        startLine: offset,
        endLine: offset + slice.length - 1,
        content: slice.join("\n"),
      };
    }

    if (toolName === "list_dir") {
      const target = this.resolveAuthorizedPath(String(a.path ?? "."), ctx.workingDir, "ro");
      const entries = readdirSync(target, { withFileTypes: true }).map((e) => ({
        name: e.name,
        type: e.isDirectory() ? "dir" : "file",
      }));
      return { path: target, entries };
    }

    if (toolName === "write_file") {
      const target = this.resolveAuthorizedPath(String(a.path ?? ""), ctx.workingDir, "rw");
      const content = String(a.content ?? "");
      mkdirSync(dirname(target), { recursive: true });
      if (a.mode === "append") {
        appendFileSync(target, content, "utf8");
      } else {
        const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
        writeFileSync(tmp, content, "utf8");
        renameSync(tmp, target);
      }
      return { ok: true, path: target, bytes: Buffer.byteLength(content, "utf8") };
    }

    if (toolName === "run_cmd") {
      const shellCfg = this.getShellConfig();
      if (!shellCfg.enabled) {
        throw new NangoError("POLICY_DENIED", "Local shell execution is disabled in settings");
      }
      const command = String(a.command ?? "").trim();
      if (!command) throw new NangoError("INVALID_STATE", "Command is required");
      const cwd = a.cwd
        ? this.resolveAuthorizedPath(String(a.cwd), ctx.workingDir, "rw")
        : resolveRealPath(primaryRoot);
      const timeoutMs = ctx.timeoutMs ?? shellCfg.timeoutSec * 1000;
      const { bin, args: buildArgs } = resolveShell(shellCfg.defaultShell);
      return await this.runCommand(bin, buildArgs(command), cwd, timeoutMs, ctx.signal);
    }

    throw new NangoError("NOT_FOUND", `Unknown fs tool: ${toolName}`);
  }

  private getShellConfig() {
    return (
      this.opts.getShellConfig?.() ?? {
        enabled: true,
        timeoutSec: 60,
        defaultShell: "auto",
      }
    );
  }

  // SECURITY: Delegate to @nango/kernel evaluatePathAccess so use-point I/O and SecurityGateway share one algorithm.
  private resolveAuthorizedPath(
    inputPath: string,
    workingDir: string | null,
    requiredAccess: "ro" | "rw",
  ): string {
    const blockedPaths = this.opts.blockedPaths
      ? [...DEFAULT_BLOCKED_PATHS, ...this.opts.blockedPaths]
      : DEFAULT_BLOCKED_PATHS;
    const access = evaluatePathAccess({
      target: inputPath,
      isWrite: requiredAccess === "rw",
      defaultRoot: this.opts.defaultRoot,
      workingDir,
      authorizedPaths: this.opts.getAuthorizedPaths?.(),
      blockedPaths,
    });
    if (!access.allowed) {
      throw new NangoError("POLICY_DENIED", access.reason);
    }
    return access.resolvedPath;
  }

  private runCommand(
    bin: string,
    args: string[],
    cwd: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return new Promise((resolvePromise) => {
      execFile(
        bin,
        args,
        {
          cwd,
          env: buildSafeChildEnv(),
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          signal,
        },
        (err, stdout, stderr) => {
          const code =
            err && typeof (err as { code?: unknown }).code === "number"
              ? (err as { code: number }).code
              : err
                ? 1
                : 0;
          resolvePromise({
            exitCode: code,
            stdout: stdout.slice(0, MAX_OUTPUT_CHARS),
            stderr: stderr.slice(0, MAX_OUTPUT_CHARS),
          });
        },
      );
    });
  }
}
