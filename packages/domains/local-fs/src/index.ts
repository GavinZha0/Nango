// Path-jailed host file & local CLI ToolProvider sharing @nango/kernel PathJail.
import { execFile } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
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
export { createLocalFsGuards } from "./guard.js";
import { createLocalFsGuards } from "./guard.js";
import {
  buildEditSnippet,
  findFilesByGlob,
  formatNumberedLines,
  grepFilesContent,
  listDirectoryRecursive,
} from "./search.js";

export interface LocalFsOptions {
  defaultRoot: string;
  blockedPaths?: readonly string[];
  getAuthorizedPaths?: () => AuthorizedPath[];
  getShellConfig?: () => { enabled: boolean; timeoutSec: number; defaultShell: string };
}

const RUN_CMD_MAX_BUFFER = 8 * 1024 * 1024;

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

function atomicWriteFile(target: string, content: string): void {
  let existingMode: number | undefined;
  try {
    existingMode = statSync(target).mode & 0o777;
  } catch {
    // New file — let OS umask decide default mode.
  }
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, content, "utf8");
    if (existingMode !== undefined) {
      chmodSync(tmp, existingMode);
    }
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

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

  guards() {
    return createLocalFsGuards();
  }

  async listTools(_caps: CapabilityGrant): Promise<ToolDefinition[]> {
    const tools: ToolDefinition[] = [
      {
        name: "read_file",
        description:
          "Read a UTF-8 text file within the workspace or authorized directories. Returns 1-based numbered lines by default so you can inspect exact text before calling edit_file.",
        isWrite: false,
        riskLevel: "low",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative or authorized absolute file path" },
            offset: { type: "number", description: "1-based starting line (default 1)" },
            limit: { type: "number", description: "Max lines to read (default 200, max 1000)" },
            lineNumbers: {
              type: "boolean",
              description: "Prefix each line with its 1-based line number (default true)",
            },
          },
          required: ["path"],
        },
      },
      {
        name: "list_dir",
        description:
          "List files and subdirectories inside an authorized directory (optionally recursive up to depth 5; skips node_modules and .git unless listed directly).",
        isWrite: false,
        riskLevel: "low",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Directory path (default '.')" },
            depth: {
              type: "integer",
              minimum: 1,
              maximum: 5,
              description: "Traversal depth (default 1, max 5)",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 1000,
              description: "Maximum entries to return (default 200)",
            },
          },
        },
      },
      {
        name: "find_files",
        description:
          "Find files matching a glob pattern (e.g. '**/*.ts', '*.json') under an authorized root directory.",
        isWrite: false,
        riskLevel: "low",
        inputSchema: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Glob pattern (e.g. '**/*.ts', 'src/*.md')" },
            path: { type: "string", description: "Starting directory (default '.')" },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 1000,
              description: "Maximum matching files to return (default 200)",
            },
          },
          required: ["pattern"],
        },
      },
      {
        name: "grep_files",
        description:
          "Search UTF-8 text files by regular expression under an authorized directory (skips binary files, files > 2 MB, node_modules, and .git).",
        isWrite: false,
        riskLevel: "low",
        inputSchema: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "JavaScript regular expression pattern" },
            path: { type: "string", description: "Starting directory (default '.')" },
            glob: {
              type: "string",
              description: "Optional file glob filter (e.g. '*.ts', 'src/**/*.md')",
            },
            ignoreCase: {
              type: "boolean",
              description: "Case-insensitive matching (default false)",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 500,
              description: "Maximum matching lines to return (default 100)",
            },
          },
          required: ["pattern"],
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
      {
        name: "edit_file",
        description:
          "Replace exact text in an existing UTF-8 file atomically. oldText must match verbatim (do not include read_file line-number prefixes) and must occur exactly once unless replaceAll is true.",
        isWrite: true,
        riskLevel: "low",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Target file path" },
            oldText: { type: "string", description: "Exact substring to find and replace" },
            newText: { type: "string", description: "Replacement text" },
            replaceAll: {
              type: "boolean",
              description:
                "Replace all occurrences instead of requiring a unique match (default false)",
            },
          },
          required: ["path", "oldText", "newText"],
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
      const lineNumbers = a.lineNumbers !== false;
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      return {
        path: target,
        totalLines: lines.length,
        startLine: offset,
        endLine: offset + slice.length - 1,
        content: lineNumbers ? formatNumberedLines(slice, offset) : slice.join("\n"),
      };
    }

    if (toolName === "list_dir") {
      const target = this.resolveAuthorizedPath(String(a.path ?? "."), ctx.workingDir, "ro");
      const depth = Math.max(1, Math.min(5, Math.floor(Number(a.depth ?? 1))));
      const limit = Math.max(1, Math.min(1000, Math.floor(Number(a.limit ?? 200))));
      const { entries, truncated } = listDirectoryRecursive({
        root: target,
        depth,
        limit,
        isAllowed: (abs) => this.isPathAllowed(abs, ctx.workingDir, "ro"),
      });
      return { path: target, entries, truncated };
    }

    if (toolName === "find_files") {
      const pattern = String(a.pattern ?? "").trim();
      if (!pattern) throw new NangoError("INVALID_STATE", "pattern is required");
      const root = this.resolveAuthorizedPath(String(a.path ?? "."), ctx.workingDir, "ro");
      const limit = Math.max(1, Math.min(1000, Math.floor(Number(a.limit ?? 200))));
      const { files, total, truncated, hint } = findFilesByGlob({
        root,
        pattern,
        limit,
        isAllowed: (abs) => this.isPathAllowed(abs, ctx.workingDir, "ro"),
      });
      return { path: root, pattern, files, total, truncated, ...(hint ? { hint } : {}) };
    }

    if (toolName === "grep_files") {
      const pattern = String(a.pattern ?? "");
      if (!pattern) throw new NangoError("INVALID_STATE", "pattern is required");
      const root = this.resolveAuthorizedPath(String(a.path ?? "."), ctx.workingDir, "ro");
      const glob = typeof a.glob === "string" ? a.glob : undefined;
      const ignoreCase = a.ignoreCase === true;
      const limit = Math.max(1, Math.min(500, Math.floor(Number(a.limit ?? 100))));
      const { matches, total, truncated, hint } = grepFilesContent({
        root,
        pattern,
        glob,
        ignoreCase,
        limit,
        isAllowed: (abs) => this.isPathAllowed(abs, ctx.workingDir, "ro"),
        readText: (abs) => readFileSync(abs, "utf8"),
      });
      return { path: root, pattern, matches, total, truncated, ...(hint ? { hint } : {}) };
    }

    if (toolName === "write_file") {
      const target = this.resolveAuthorizedPath(String(a.path ?? ""), ctx.workingDir, "rw");
      const content = String(a.content ?? "");
      mkdirSync(dirname(target), { recursive: true });
      if (a.mode === "append") {
        appendFileSync(target, content, "utf8");
      } else {
        atomicWriteFile(target, content);
      }
      return { path: target, bytes: Buffer.byteLength(content, "utf8") };
    }

    if (toolName === "edit_file") {
      const target = this.resolveAuthorizedPath(String(a.path ?? ""), ctx.workingDir, "rw");
      const oldText = String(a.oldText ?? "");
      const newText = String(a.newText ?? "");
      const replaceAll = a.replaceAll === true;
      if (!oldText) {
        throw new NangoError("INVALID_STATE", "oldText must be a non-empty string.");
      }
      const existing = readFileSync(target, "utf8");
      const parts = existing.split(oldText);
      const count = parts.length - 1;
      if (count === 0) {
        throw new NangoError("INVALID_STATE", `oldText not found in '${target}'.`, {
          hint: "Call read_file and pass the exact verbatim text (without line-number prefixes).",
        });
      }
      if (count > 1 && !replaceAll) {
        throw new NangoError("INVALID_STATE", `oldText matched ${count} times in '${target}'.`, {
          hint: "Provide more surrounding context for a unique match or pass replaceAll: true.",
        });
      }
      const firstIndex = existing.indexOf(oldText);
      const updated = replaceAll
        ? parts.join(newText)
        : existing.slice(0, firstIndex) + newText + existing.slice(firstIndex + oldText.length);
      atomicWriteFile(target, updated);
      return {
        path: target,
        replacements: replaceAll ? count : 1,
        snippet: buildEditSnippet(updated, firstIndex, newText.length),
      };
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

  private isPathAllowed(
    inputPath: string,
    workingDir: string | null,
    requiredAccess: "ro" | "rw",
  ): boolean {
    const blockedPaths = this.opts.blockedPaths
      ? [...DEFAULT_BLOCKED_PATHS, ...this.opts.blockedPaths]
      : DEFAULT_BLOCKED_PATHS;
    return evaluatePathAccess({
      target: inputPath,
      isWrite: requiredAccess === "rw",
      defaultRoot: this.opts.defaultRoot,
      workingDir,
      authorizedPaths: this.opts.getAuthorizedPaths?.(),
      blockedPaths,
    }).allowed;
  }

  private runCommand(
    bin: string,
    args: string[],
    cwd: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ exitCode: number; stdout: string; stderr: string; durationMs: number }> {
    const startedAt = Date.now();
    return new Promise((resolvePromise) => {
      execFile(
        bin,
        args,
        {
          cwd,
          env: buildSafeChildEnv(),
          timeout: timeoutMs,
          maxBuffer: RUN_CMD_MAX_BUFFER,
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
            stdout,
            stderr,
            durationMs: Date.now() - startedAt,
          });
        },
      );
    });
  }
}
