// Path-jailed host file & local CLI ToolProvider (blocks traversal & symlink escapes).
import { execFile } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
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

const BLOCKED_SENSITIVE_ROOTS = [
  join(homedir(), "Nango", "data"),
  join(homedir(), ".nango"),
  join(homedir(), ".ssh"),
  join(homedir(), ".aws"),
  join(homedir(), ".gnupg"),
];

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

function resolveRealPath(p: string): string {
  const abs = resolve(p);
  if (existsSync(abs)) return realpathSync(abs);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ""));
    cur = parent;
    if (existsSync(cur)) return join(realpathSync(cur), ...tail);
  }
}

function isWithin(root: string, target: string): boolean {
  const norm = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  const r = norm(resolveRealPath(root));
  const t = norm(resolveRealPath(target));
  return t === r || t.startsWith(r + "\\") || t.startsWith(r + "/");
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
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string", description: "Shell command to execute" },
            cwd: { type: "string", description: "Optional working directory inside workspace" },
            timeoutSec: { type: "number", description: "Timeout in seconds (1-600)" },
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
      const target = this.resolveAuthorizedPath(String(a.path ?? ""), primaryRoot, "ro");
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
      const target = this.resolveAuthorizedPath(String(a.path ?? "."), primaryRoot, "ro");
      const entries = readdirSync(target, { withFileTypes: true }).map((e) => ({
        name: e.name,
        type: e.isDirectory() ? "dir" : "file",
      }));
      return { path: target, entries };
    }

    if (toolName === "write_file") {
      const target = this.resolveAuthorizedPath(String(a.path ?? ""), primaryRoot, "rw");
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
        ? this.resolveAuthorizedPath(String(a.cwd), primaryRoot, "rw")
        : resolveRealPath(primaryRoot);
      const timeoutSec = Math.max(1, Math.min(600, Number(a.timeoutSec ?? shellCfg.timeoutSec)));
      const { bin, args: buildArgs } = resolveShell(shellCfg.defaultShell);
      return await this.runCommand(bin, buildArgs(command), cwd, timeoutSec * 1000, ctx.signal);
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

  // SECURITY: Enforce path jail against primaryRoot (rw), extraRoots (ro | rw), and blocked sensitive roots.
  private resolveAuthorizedPath(
    inputPath: string,
    primaryRoot: string,
    requiredAccess: "ro" | "rw",
  ): string {
    const candidate = isAbsolute(inputPath) ? resolve(inputPath) : resolve(primaryRoot, inputPath);
    const blockedRoots = this.opts.blockedPaths
      ? [...BLOCKED_SENSITIVE_ROOTS, ...this.opts.blockedPaths]
      : BLOCKED_SENSITIVE_ROOTS;
    if (blockedRoots.some((root) => isWithin(root, candidate))) {
      throw new NangoError("POLICY_DENIED", `Path '${inputPath}' is inside a blocked directory`);
    }
    if (isWithin(primaryRoot, candidate)) {
      return resolveRealPath(candidate);
    }
    const extraPaths = this.opts.getAuthorizedPaths?.() ?? [];
    for (const root of extraPaths) {
      if (isWithin(root.path, candidate)) {
        if (requiredAccess === "rw" && root.access !== "rw") {
          throw new NangoError("POLICY_DENIED", `Path '${inputPath}' is inside read-only root`);
        }
        return resolveRealPath(candidate);
      }
    }
    throw new NangoError("POLICY_DENIED", `Path '${inputPath}' escapes authorized workspace roots`);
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
