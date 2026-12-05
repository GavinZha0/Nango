/**
 * Server-side SSH agent tools: `run_ssh_command` and `list_ssh_hosts`.
 *
 * See docs/ssh.md.
 */

import "server-only";

import { mkdir, stat } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { defineTool } from "@/lib/copilot/index.server";
import type { ToolDefinition } from "@/lib/copilot/index.server";
import {
  getHostFileRoot,
  resolveCreateInJail,
  resolveInJail,
} from "@/lib/host-files/jail.server";

import {
  composeWireCommand,
  execOnServer,
  getFileFromServer,
  putFileOnServer,
  SshError,
} from "./client";
import { getSshLimits } from "./limits";
import {
  listSshServersByIds,
  resolveSshServerByName,
  type ResolvedSshServer,
} from "./lookup";
import { evaluateCommandPolicy } from "./policy";

// run_ssh_command

const RunSshArgs = z.object({
  serverName: z
    .string()
    .min(1)
    .describe(
      "Slug of the ssh_server to target (the row's `name`). Call list_ssh_hosts() if unknown.",
    ),
  command: z
    .string()
    .min(1)
    .max(16000)
    .describe(
      "Single shell command to execute. Runs as the server's configured user.",
    ),
  // SECONDS, not milliseconds — the field is named explicitly so the
  // LLM does not default to its OpenSSH / setTimeout intuition.
  // Project convention: external surfaces are unitless seconds;
  // internal vars carry the `Ms` suffix.
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(300)
    .optional()
    .describe(
      "Wall-clock timeout in SECONDS (integer 1-300). NOT milliseconds. " +
        "Default is 60 seconds.",
    ),
});

export interface RunOnBoundServerOpts {
  serverName: string;
  command: string;
  timeoutSeconds?: number;
  agentSshServerIds: readonly string[];
  /**
   * Hard cap on the string that actually reaches `sshd`. Login-shell hosts
   * re-quote the whole command (`'` → `'\''`), so a caller that measures its
   * own pre-wrapped string under-reports. Left unset when the caller's cap is
   * about input size rather than wire size.
   */
  maxCommandChars?: number;
  /** Optional stdin payload forwarded to `execOnServer`. */
  stdin?: string;
  /**
   * Skip `evaluateCommandPolicy` (`commandAllow` / `commandDeny`). Used by
   * `run_skill_script_on_ssh`, whose script bytes are human-reviewed skill
   * content rather than LLM-authored shell commands.
   */
  skipCommandPolicy?: boolean;
  signal?: AbortSignal;
}

export type RunOnBoundServerResult =
  | {
      ok: true;
      serverName: string;
      host: string;
      stdout: string;
      stderr: string;
      exitCode: number | null;
      signal: string | null;
      durationMs: number;
      truncated: boolean;
    }
  | {
      ok: false;
      error: string;
      message: string;
      matchedPattern?: string;
    };

/**
 * Execute a command on an SSH server after resolving by name, checking
 * agent binding, and evaluating command allow/deny policies.
 * Shared by `run_ssh_command` and `run_skill_script_on_ssh`.
 */
export async function runOnBoundServer(
  opts: RunOnBoundServerOpts,
): Promise<RunOnBoundServerResult> {
  const allowedIds = new Set(opts.agentSshServerIds);

  // SECURITY: pass `allowedIds` into lookup so unbound servers fail
  // before `enabled` / credential decryption and return `NOT_FOUND`
  // (preventing cross-agent existence / credential-health probing).
  const lookup = await resolveSshServerByName(opts.serverName, allowedIds);
  if (!lookup.ok) {
    return { ok: false, error: lookup.error, message: lookup.message };
  }
  const server = lookup.resolved;

  // Defense-in-depth guard (unreachable against real `resolveSshServerByName`,
  // which already filters by `allowedIds` in SQL; retained for safety and
  // mocked unit tests).
  if (!allowedIds.has(server.id)) {
    return {
      ok: false,
      error: "NOT_BOUND",
      message:
        `SSH server '${opts.serverName}' exists but is not bound to ` +
        "this agent. Bind it via the agent editor, then retry.",
    };
  }

  // Policy gate — checked BEFORE we reach out to the host so a
  // denied command never opens an SSH channel. `commandAllow` is
  // null when unconstrained; non-null arrays are evaluated per
  // `lib/ssh/policy.ts`. `commandDeny` always wins on a match.
  // Skipped for reviewed skill scripts (`skipCommandPolicy: true`).
  if (!opts.skipCommandPolicy) {
    const decision = evaluateCommandPolicy(
      opts.command,
      server.commandAllow,
      server.commandDeny,
    );
    if (!decision.allowed) {
      return {
        ok: false,
        error: "POLICY_DENIED",
        message: decision.reason ?? "Command rejected by ssh_server policy.",
        ...(decision.matchedPattern
          ? { matchedPattern: decision.matchedPattern }
          : {}),
      };
    }
  }

  // Length gate on the string that actually reaches sshd. Measured here, not
  // by the caller, because a login-shell host re-quotes the whole command and
  // a caller that measures its own pre-wrapped string under-reports.
  const maxCommandChars = opts.maxCommandChars ?? getSshLimits().maxCommandChars;
  const wireLength = composeWireCommand(opts.command, server.loginShell).length;
  if (wireLength > maxCommandChars) {
    return {
      ok: false,
      error: "COMMAND_TOO_LONG",
      message:
        `Assembled SSH command is ${wireLength} characters` +
        (server.loginShell
          ? " after login-shell wrapping"
          : "") +
        `, exceeding the maximum of ${maxCommandChars}. ` +
        "Shorten the script or split the run.",
    };
  }

  try {
    const result = await execOnServer(
      {
        serverId: server.id,
        host: server.host,
        port: server.port,
        knownHostFingerprint: server.knownHostFingerprint,
        loginShell: server.loginShell,
      },
      server.auth,
      opts.command,
      {
        // Convert seconds → ms at the boundary; internals stay
        // millisecond-typed throughout (project convention).
        timeoutMs:
          opts.timeoutSeconds != null
            ? opts.timeoutSeconds * 1000
            : undefined,
        stdin: opts.stdin,
        signal: opts.signal,
      },
    );
    return {
      ok: true,
      serverName: server.name,
      host: server.host,
      // SECURITY: no `username` field on purpose. The OS user is
      // part of the credential payload, which must not reach the
      // LLM. If the agent needs to know who it ran as, `whoami`
      // returns it via the same exec channel.
      ...result,
    };
  } catch (err) {
    if (err instanceof SshError) {
      return {
        ok: false,
        error: err.code,
        message: err.message,
      };
    }
    throw err;
  }
}

/**
 * Build the `run_ssh_command` tool definition. Bound agent ids are
 * passed in so the tool can refuse calls against a server the agent
 * is NOT bound to — same pattern as `extract_dataset_by_sql`.
 */
export function buildRunSshCommandTool(opts: {
  agentSshServerIds: readonly string[];
}): ToolDefinition {
  return defineTool({
    name: "run_ssh_command",
    description:
      "Execute a single shell command on a remote SSH host. Pass " +
      "`serverName` (the ssh_server's slug — see list_ssh_hosts) and " +
      "the shell command. Optional `timeoutSeconds` is in SECONDS " +
      "(NOT milliseconds), integer 1-300, default 60. Returns " +
      "{ stdout, stderr, exitCode, signal, durationMs, truncated }. " +
      "By default the command runs in a login bash (`bash -lc`) so " +
      "the host's profile scripts (`/etc/profile`, " +
      "`~/.bash_profile`, `/etc/profile.d/*.sh`) are sourced — same " +
      "`PATH` / env as an interactive SSH session. The command runs " +
      "as the server's configured user; per-server allow / deny " +
      "patterns may reject the call before it reaches the host " +
      "(`error: 'POLICY_DENIED'`). Output is capped at " +
      "ssh.max_output_bytes (default 1 MiB per stream); " +
      "exceeding sets `truncated: true`.",
    parameters: RunSshArgs,
    execute: async (rawArgs, ctx?: { abortSignal?: AbortSignal }) => {
      const args = RunSshArgs.parse(rawArgs);
      return runOnBoundServer({
        serverName: args.serverName,
        command: args.command,
        timeoutSeconds: args.timeoutSeconds,
        agentSshServerIds: opts.agentSshServerIds,
        signal: ctx?.abortSignal,
      });
    },
  });
}

// list_ssh_hosts

const ListSshArgs = z.object({});

/**
 * Build the `list_ssh_hosts` tool definition. Returns only servers
 * bound to this agent — auth blobs are NOT loaded (just the public
 * connection metadata).
 */
export function buildListSshHostsTool(opts: {
  agentSshServerIds: readonly string[];
}): ToolDefinition {
  const ids = [...opts.agentSshServerIds];
  return defineTool({
    name: "list_ssh_hosts",
    description:
      "List the SSH hosts bound to this agent. Returns " +
      "[{ id, name, description, host, port, commandAllow, commandDeny, sftpEnabled }]. " +
      "Pass `name` as the `serverName` argument to run_ssh_command.",
    parameters: ListSshArgs,
    execute: async () => {
      const hosts = await listSshServersByIds(ids);
      return { hosts };
    },
  });
}

// SFTP (ssh_push_file / ssh_pull_file)

const SftpPutArgs = z.object({
  serverName: z
    .string()
    .min(1)
    .describe("Slug of the ssh_server to upload to (must have SFTP enabled)."),
  localPath: z
    .string()
    .min(1)
    .describe(
      "Source file path relative to the host-file shared folder (host.file.root).",
    ),
  remotePath: z
    .string()
    .min(1)
    .describe("Destination file path on the remote SSH host."),
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(300)
    .optional()
    .describe("Wall-clock timeout in SECONDS (1-300). Default 60."),
});

const SftpGetArgs = z.object({
  serverName: z
    .string()
    .min(1)
    .describe("Slug of the ssh_server to download from (must have SFTP enabled)."),
  remotePath: z
    .string()
    .min(1)
    .describe("Source file path on the remote SSH host."),
  localPath: z
    .string()
    .min(1)
    .describe(
      "Destination file path relative to the host-file shared folder (host.file.root).",
    ),
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(300)
    .optional()
    .describe("Wall-clock timeout in SECONDS (1-300). Default 60."),
});

type SftpPrepOk = { ok: true; server: ResolvedSshServer; root: string };
type SftpPrepErr = { ok: false; error: string; message: string };

async function prepareSftpTransfer(
  serverName: string,
  remotePath: string,
  agentSshServerIds: readonly string[],
): Promise<SftpPrepOk | SftpPrepErr> {
  if (remotePath.includes("\0") || remotePath.trim().length === 0) {
    return {
      ok: false,
      error: "INVALID_PATH",
      message: "remotePath must be a non-empty path without NUL bytes.",
    };
  }

  const allowedIds = new Set(agentSshServerIds);
  const lookup = await resolveSshServerByName(serverName, allowedIds);
  if (!lookup.ok) {
    return { ok: false, error: lookup.error, message: lookup.message };
  }
  const server = lookup.resolved;

  if (!server.sftpEnabled) {
    return {
      ok: false,
      error: "SFTP_DISABLED",
      message:
        `Permission denied: SFTP file transfer is disabled on SSH server '${serverName}'. ` +
        "Enable the 'SFTP file' option on this SSH server to allow uploads and downloads.",
    };
  }

  const root = getHostFileRoot();
  if (!root) {
    return {
      ok: false,
      error: "ROOT_NOT_CONFIGURED",
      message:
        "Host-file shared folder (`host.file.root`) is not configured; SFTP local transfers require it.",
    };
  }

  return { ok: true, server, root };
}

/** Build the `ssh_push_file` tool definition (upload from host-file jail to remote SSH host). */
export function buildSshPushFileTool(opts: {
  agentSshServerIds: readonly string[];
}): ToolDefinition {
  return defineTool({
    name: "ssh_push_file",
    description:
      "Upload a file from the local host-file shared folder to a bound SSH host via SFTP. " +
      "Requires the target SSH server to have SFTP enabled (`[sftp]`).",
    parameters: SftpPutArgs,
    execute: async (rawArgs, ctx?: { abortSignal?: AbortSignal }) => {
      const args = SftpPutArgs.parse(rawArgs);
      const prep = await prepareSftpTransfer(
        args.serverName,
        args.remotePath,
        opts.agentSshServerIds,
      );
      if (!prep.ok) return prep;

      const jailed = await resolveInJail(prep.root, args.localPath, "read");
      if (!jailed.ok) {
        return { ok: false, error: jailed.error, message: jailed.message };
      }

      let st: Awaited<ReturnType<typeof stat>>;
      try {
        st = await stat(jailed.absPath);
      } catch {
        return {
          ok: false,
          error: "NOT_FOUND",
          message: `Local file '${jailed.relPath}' does not exist.`,
        };
      }
      if (!st.isFile()) {
        return {
          ok: false,
          error: "INVALID_PATH",
          message: `Local path '${jailed.relPath}' is not a regular file.`,
        };
      }
      const maxBytes = getSshLimits().sftpMaxBytes;
      if (st.size > maxBytes) {
        return {
          ok: false,
          error: "FILE_TOO_LARGE",
          message: `Local file '${jailed.relPath}' is ${st.size} bytes, exceeding the ${maxBytes}-byte SFTP limit.`,
        };
      }

      try {
        const res = await putFileOnServer(
          {
            serverId: prep.server.id,
            host: prep.server.host,
            port: prep.server.port,
            knownHostFingerprint: prep.server.knownHostFingerprint,
          },
          prep.server.auth,
          jailed.absPath,
          args.remotePath,
          st.size,
          {
            timeoutMs:
              args.timeoutSeconds != null
                ? args.timeoutSeconds * 1000
                : undefined,
            signal: ctx?.abortSignal,
          },
        );
        return {
          ok: true,
          serverName: prep.server.name,
          host: prep.server.host,
          localPath: jailed.relPath,
          remotePath: args.remotePath,
          ...res,
        };
      } catch (err) {
        if (err instanceof SshError) {
          return { ok: false, error: err.code, message: err.message };
        }
        throw err;
      }
    },
  });
}

/** Build the `ssh_pull_file` tool definition (download from remote SSH host to host-file jail). */
export function buildSshPullFileTool(opts: {
  agentSshServerIds: readonly string[];
}): ToolDefinition {
  return defineTool({
    name: "ssh_pull_file",
    description:
      "Download a file from a bound SSH host to the local host-file shared folder via SFTP. " +
      "Requires the target SSH server to have SFTP enabled (`[sftp]`).",
    parameters: SftpGetArgs,
    execute: async (rawArgs, ctx?: { abortSignal?: AbortSignal }) => {
      const args = SftpGetArgs.parse(rawArgs);
      const prep = await prepareSftpTransfer(
        args.serverName,
        args.remotePath,
        opts.agentSshServerIds,
      );
      if (!prep.ok) return prep;

      const jailed = await resolveCreateInJail(prep.root, args.localPath);
      if (!jailed.ok) {
        return { ok: false, error: jailed.error, message: jailed.message };
      }

      await mkdir(path.dirname(jailed.absPath), { recursive: true });

      try {
        const res = await getFileFromServer(
          {
            serverId: prep.server.id,
            host: prep.server.host,
            port: prep.server.port,
            knownHostFingerprint: prep.server.knownHostFingerprint,
          },
          prep.server.auth,
          args.remotePath,
          jailed.absPath,
          {
            timeoutMs:
              args.timeoutSeconds != null
                ? args.timeoutSeconds * 1000
                : undefined,
            signal: ctx?.abortSignal,
          },
        );
        return {
          ok: true,
          serverName: prep.server.name,
          host: prep.server.host,
          remotePath: args.remotePath,
          localPath: jailed.relPath,
          ...res,
        };
      } catch (err) {
        if (err instanceof SshError) {
          return { ok: false, error: err.code, message: err.message };
        }
        throw err;
      }
    },
  });
}
