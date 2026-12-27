// Built-in SSH ToolProvider: list_ssh_hosts, run_ssh_command, run_skill_script_on_ssh, and SFTP.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isWithinRoot, resolveRealPath } from "@nango/kernel";
import {
  NangoError,
  evaluateShellCommandPolicy,
  type CapabilityGrant,
  type SkillDefinition,
  type SshHostConfig,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";
import {
  SshConnectionPool,
  shellSingleQuote,
  wrapBashScriptForStdin,
  type SshAuthMaterial,
} from "./client.js";

export interface SshToolProviderOptions {
  pool: SshConnectionPool;
  defaultRoot: string;
  getHosts: () => ReadonlyMap<string, SshHostConfig>;
  getAgentSshHosts?: (agentId: string) => readonly string[] | undefined;
  getSkills?: () => ReadonlyMap<string, SkillDefinition>;
  getAgentSkills?: (agentId: string) => readonly string[] | undefined;
  resolveAuth: (credentialRef: string, userId?: string) => SshAuthMaterial | null;
}

export function formatAvailableSshHostsPrompt(hosts: readonly SshHostConfig[]): string {
  const active = hosts.filter((h) => h.enabled);
  if (active.length === 0) return "";
  const lines = [
    "## Bound SSH Hosts",
    "Use `run_ssh_command` with `hostId` to execute commands on bound hosts (or `list_ssh_hosts` for full policy details). Built-in read-only diagnostics are allowed automatically; mutating commands require confirmation.",
  ];
  for (const h of active) {
    const flags = [h.loginShell ? "login-shell" : "raw-exec", ...(h.sftpEnabled ? ["sftp"] : [])];
    const desc = h.description?.trim() ? ` — ${h.description.trim()}` : "";
    lines.push(`- \`${h.id}\` (${h.name}, ${h.host}:${h.port}, ${flags.join(", ")})${desc}`);
  }
  return lines.join("\n");
}

function decodeScriptBytesStrict(raw: Buffer, filename: string): string {
  if (raw.includes(0)) {
    throw new NangoError("INVALID_STATE", `Script '${filename}' contains NUL bytes.`);
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    return text.replace(/^\uFEFF/, "");
  } catch {
    throw new NangoError("INVALID_STATE", `Script '${filename}' is not valid UTF-8.`);
  }
}

export class SshToolProvider implements ToolProvider {
  readonly namespace = "ssh";
  private readonly opts: SshToolProviderOptions;

  constructor(opts: SshToolProviderOptions) {
    this.opts = opts;
  }

  private resolveBoundHosts(caps: CapabilityGrant): SshHostConfig[] {
    const refs = caps.sshHosts ?? [];
    if (refs.length === 0) return [];
    const all = this.opts.getHosts();
    const out: SshHostConfig[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const found = all.get(ref) ?? [...all.values()].find((h) => h.name === ref);
      if (found && found.enabled && !seen.has(found.id)) {
        seen.add(found.id);
        out.push(found);
      }
    }
    return out;
  }

  private hasSshSkills(caps: CapabilityGrant): boolean {
    const skillRefs = caps.skills ?? [];
    if (skillRefs.length === 0 || !this.opts.getSkills) return false;
    const skills = this.opts.getSkills();
    for (const ref of skillRefs) {
      const sk = skills.get(ref) ?? [...skills.values()].find((s) => s.name === ref);
      if (sk && sk.scriptsOnSsh.length > 0) return true;
    }
    return false;
  }

  async listTools(caps: CapabilityGrant): Promise<ToolDefinition[]> {
    const bound = this.resolveBoundHosts(caps);
    if (bound.length === 0) return [];

    const tools: ToolDefinition[] = [
      {
        name: "list_ssh_hosts",
        description:
          "List SSH hosts bound to this agent, including hostId, description, SFTP support, and command policies.",
        inputSchema: { type: "object", properties: {} },
        isWrite: false,
        requiresApproval: false,
        riskLevel: "low",
      },
      {
        name: "run_ssh_command",
        description:
          "Execute a shell command on a bound remote SSH host. Pass hostId (from list_ssh_hosts) and command. Built-in read-only commands run automatically; mutating commands may require human approval.",
        inputSchema: {
          type: "object",
          properties: {
            hostId: { type: "string", description: "Bound SSH host id or name" },
            command: { type: "string", minLength: 1, maxLength: 16000 },
            timeoutSeconds: {
              type: "integer",
              minimum: 1,
              maximum: 300,
              description: "Execution timeout in seconds (1-300, default 60)",
            },
          },
          required: ["hostId", "command"],
        },
        // Dynamic risk & approval are enforced by the registered SSH SecurityGateway guard.
        isWrite: false,
        requiresApproval: false,
        riskLevel: "low",
      },
    ];

    if (this.hasSshSkills(caps)) {
      tools.push({
        name: "run_skill_script_on_ssh",
        description:
          "Execute a reviewed skill script (declared in scripts-on-ssh) on a bound SSH host via stdin streaming.",
        inputSchema: {
          type: "object",
          properties: {
            skill: { type: "string", description: "Skill id or name" },
            filename: {
              type: "string",
              description: "Script path relative to the skill directory",
            },
            hostId: { type: "string", description: "Bound SSH host id or name" },
            args: {
              type: "array",
              items: { type: "string" },
              description: "Optional CLI arguments passed to the script",
            },
            timeoutSeconds: { type: "integer", minimum: 1, maximum: 300 },
          },
          required: ["skill", "filename", "hostId"],
        },
        isWrite: true,
        requiresApproval: true,
        riskLevel: "high",
      });
    }

    if (bound.some((h) => h.sftpEnabled)) {
      tools.push(
        {
          name: "ssh_pull_file",
          description:
            "Download a file from a bound SFTP-enabled SSH host to a local workspace path.",
          inputSchema: {
            type: "object",
            properties: {
              hostId: { type: "string", description: "Bound SSH host id or name" },
              remotePath: { type: "string", description: "Remote file path on the SSH host" },
              path: { type: "string", description: "Local destination file path inside workspace" },
            },
            required: ["hostId", "remotePath", "path"],
          },
          isWrite: true,
          requiresApproval: false,
          riskLevel: "low",
        },
        {
          name: "ssh_push_file",
          description: "Upload a local workspace file to a bound SFTP-enabled SSH host.",
          inputSchema: {
            type: "object",
            properties: {
              hostId: { type: "string", description: "Bound SSH host id or name" },
              path: { type: "string", description: "Local source file path inside workspace" },
              remotePath: {
                type: "string",
                description: "Remote destination path on the SSH host",
              },
            },
            required: ["hostId", "path", "remotePath"],
          },
          isWrite: true,
          requiresApproval: true,
          riskLevel: "high",
        },
      );
    }

    return tools;
  }

  private isHostBoundToAgent(host: SshHostConfig, agentId: string): boolean {
    const bound = this.opts.getAgentSshHosts?.(agentId);
    if (!bound) return true;
    return bound.includes(host.id) || bound.includes(host.name);
  }

  private resolveTargetHost(hostRef: string, agentId: string): SshHostConfig {
    const all = this.opts.getHosts();
    const host = all.get(hostRef) ?? [...all.values()].find((h) => h.name === hostRef);
    if (!host || !host.enabled || !this.isHostBoundToAgent(host, agentId)) {
      throw new NangoError("NOT_FOUND", `SSH host not found or disabled: '${hostRef}'`);
    }
    return host;
  }

  private resolveHostAuth(host: SshHostConfig, userId?: string): SshAuthMaterial {
    const auth = this.opts.resolveAuth(host.credentialRef, userId);
    if (!auth) {
      throw new NangoError(
        "NOT_FOUND",
        `SSH credential '${host.credentialRef}' not found or incompatible for host '${host.id}'.`,
      );
    }
    return auth;
  }

  private resolveLocalPath(rawPath: string, ctx: ToolExecContext): string {
    const base = ctx.workingDir ?? this.opts.defaultRoot;
    const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(base, rawPath);
    if (!isWithinRoot(base, candidate) && !isWithinRoot(this.opts.defaultRoot, candidate)) {
      throw new NangoError("POLICY_DENIED", `Local path '${rawPath}' escapes workspace root.`);
    }
    return resolveRealPath(candidate);
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;

    if (toolName === "list_ssh_hosts") {
      const items = [...this.opts.getHosts().values()]
        .filter((h) => h.enabled && this.isHostBoundToAgent(h, ctx.agentId))
        .map((h) => ({
          id: h.id,
          name: h.name,
          description: h.description ?? "",
          host: h.host,
          port: h.port,
          loginShell: h.loginShell,
          sftpEnabled: h.sftpEnabled,
          commandAllow: h.commandAllow,
          commandDeny: h.commandDeny,
        }));
      return { items };
    }

    const hostRef = String(input.hostId ?? "").trim();
    if (!hostRef) throw new NangoError("INVALID_STATE", "hostId is required.");
    const host = this.resolveTargetHost(hostRef, ctx.agentId);
    const auth = this.resolveHostAuth(host, ctx.userId);
    const target = {
      hostId: host.id,
      host: host.host,
      port: host.port,
      knownHostFingerprint: host.knownHostFingerprint ?? null,
      loginShell: host.loginShell,
    };

    if (toolName === "run_ssh_command") {
      const command = String(input.command ?? "");
      if (!command.trim()) throw new NangoError("INVALID_STATE", "command is required.");
      // Defense-in-depth: enforce host policy even if invoked outside SecurityGateway.
      const decision = evaluateShellCommandPolicy(command, {
        commandAllow: host.commandAllow,
        commandDeny: host.commandDeny,
      });
      if (!decision.allowed) {
        throw new NangoError("POLICY_DENIED", decision.reason ?? "Command rejected by SSH policy.");
      }
      const timeoutSec =
        typeof input.timeoutSeconds === "number"
          ? Math.max(1, Math.min(300, Math.round(input.timeoutSeconds)))
          : 60;
      const res = await this.opts.pool.execCommand(target, auth, command, {
        timeoutMs: timeoutSec * 1000,
        signal: ctx.signal,
      });
      return { hostId: host.id, host: host.host, ...res };
    }

    if (toolName === "run_skill_script_on_ssh") {
      const skillRef = String(input.skill ?? "").trim();
      const filename = String(input.filename ?? "")
        .replace(/\\/g, "/")
        .replace(/^\/+/, "");
      const skills = this.opts.getSkills?.();
      const skill =
        skills?.get(skillRef) ?? [...(skills?.values() ?? [])].find((s) => s.name === skillRef);
      const boundSkills = this.opts.getAgentSkills?.(ctx.agentId);
      const skillAllowed =
        !boundSkills ||
        (skill != null && (boundSkills.includes(skill.id) || boundSkills.includes(skill.name)));
      if (!skill || !skillAllowed) {
        throw new NangoError("NOT_FOUND", `Skill not found: '${skillRef}'`);
      }
      if (!skill.scriptsOnSsh.includes(filename)) {
        throw new NangoError(
          "POLICY_DENIED",
          `Script '${filename}' is not declared in scripts-on-ssh of skill '${skill.id}'.`,
        );
      }
      const absScript = join(skill.dirPath, filename);
      if (!isWithinRoot(skill.dirPath, absScript) || !existsSync(absScript)) {
        throw new NangoError("NOT_FOUND", `Skill script file not found: '${filename}'`);
      }
      const rawBytes = readFileSync(absScript);
      const scriptText = decodeScriptBytesStrict(rawBytes, filename);
      const scriptSha256 = createHash("sha256").update(rawBytes).digest("hex");
      const cliArgs = Array.isArray(input.args) ? input.args.map(String) : [];
      const quotedArgs = cliArgs.map(shellSingleQuote).join(" ");
      const isPython = filename.endsWith(".py");
      const interpreterCmd = isPython
        ? quotedArgs
          ? `python3 - ${quotedArgs}`
          : "python3 -"
        : quotedArgs
          ? `bash -s -- ${quotedArgs}`
          : "bash -s";
      const stdinPayload = isPython ? scriptText : wrapBashScriptForStdin(scriptText);
      const timeoutSec =
        typeof input.timeoutSeconds === "number"
          ? Math.max(1, Math.min(300, Math.round(input.timeoutSeconds)))
          : 60;
      const res = await this.opts.pool.execCommand(target, auth, interpreterCmd, {
        timeoutMs: timeoutSec * 1000,
        stdin: stdinPayload,
        signal: ctx.signal,
      });
      return {
        ok: res.exitCode === 0,
        hostId: host.id,
        host: host.host,
        skill: skill.id,
        script: filename,
        scriptSha256,
        ...res,
      };
    }

    if (toolName === "ssh_pull_file" || toolName === "ssh_push_file") {
      if (!host.sftpEnabled) {
        throw new NangoError("POLICY_DENIED", `SFTP is disabled on SSH host '${host.id}'.`);
      }
      const remotePath = String(input.remotePath ?? "").trim();
      const localRaw = String(input.path ?? "").trim();
      if (!remotePath || !localRaw) {
        throw new NangoError("INVALID_STATE", "Both path and remotePath are required.");
      }
      const localPath = this.resolveLocalPath(localRaw, ctx);
      if (toolName === "ssh_pull_file") {
        const res = await this.opts.pool.pullFile(target, auth, remotePath, localPath, {
          signal: ctx.signal,
        });
        return { ok: true, hostId: host.id, remotePath, localPath, ...res };
      }
      const res = await this.opts.pool.pushFile(target, auth, localPath, remotePath, {
        signal: ctx.signal,
      });
      return { ok: true, hostId: host.id, localPath, remotePath, ...res };
    }

    throw new NangoError("NOT_FOUND", `Unknown SSH tool: '${toolName}'`);
  }
}
