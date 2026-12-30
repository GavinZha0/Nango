// Built-in SSH ToolProvider: run_ssh_command, run_skill_script_on_ssh, ssh_download_file, ssh_upload_file.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isWithinRoot, resolveRealPath } from "@nango/kernel";
import {
  NangoError,
  evaluateShellCommandPolicy,
  type CapabilityGrant,
  type PromptBlock,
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
import { createSshGuards } from "./guard.js";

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
    "## Available SSH Hosts",
    "Use `run_ssh_command` with `hostId` to execute commands on bound hosts. Built-in read-only diagnostics run automatically; mutating commands require approval.",
  ];
  for (const h of active) {
    const flags = [
      h.loginShell ? "login-shell" : "raw-exec",
      ...(h.sftpEnabled ? ["sftp"] : []),
      ...(h.commandAllow.length > 0 ? [`allow:${h.commandAllow.length}`] : []),
      ...(h.commandDeny.length > 0 ? [`deny:${h.commandDeny.length}`] : []),
    ];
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

  guards() {
    return createSshGuards({
      getHosts: this.opts.getHosts,
      getAgentSshHosts: this.opts.getAgentSshHosts,
    });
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

  promptBlocks(caps: CapabilityGrant): PromptBlock[] {
    const bound = this.resolveBoundHosts(caps);
    if (bound.length === 0) return [];
    const lines = [
      "Use `run_ssh_command` with `hostId` to execute commands on bound hosts. Built-in read-only diagnostics run automatically; mutating commands require approval.",
    ];
    for (const h of bound) {
      const flags = [
        h.loginShell ? "login-shell" : "raw-exec",
        ...(h.sftpEnabled ? ["sftp"] : []),
        ...(h.commandAllow.length > 0 ? [`allow:${h.commandAllow.length}`] : []),
        ...(h.commandDeny.length > 0 ? [`deny:${h.commandDeny.length}`] : []),
      ];
      const desc = h.description?.trim() ? ` — ${h.description.trim()}` : "";
      lines.push(`- \`${h.id}\` (${h.name}, ${h.host}:${h.port}, ${flags.join(", ")})${desc}`);
    }
    return [
      {
        id: "ssh.catalog",
        slot: "capabilities",
        placement: "system",
        title: "Available SSH Hosts",
        text: lines.join("\n"),
        requiresTools: [
          "run_ssh_command",
          "run_skill_script_on_ssh",
          "ssh_download_file",
          "ssh_upload_file",
        ],
      },
    ];
  }

  async listTools(caps: CapabilityGrant): Promise<ToolDefinition[]> {
    const bound = this.resolveBoundHosts(caps);
    if (bound.length === 0) return [];

    const tools: ToolDefinition[] = [
      {
        name: "run_ssh_command",
        description:
          "Execute a shell command on a bound remote SSH host (hostId from Available SSH Hosts). Built-in read-only diagnostics are auto-allowed by the shell-policy guard; mutating commands require human approval.",
        inputSchema: {
          type: "object",
          properties: {
            hostId: { type: "string", description: "Bound SSH host id or name" },
            command: { type: "string", minLength: 1, maxLength: 16000 },
          },
          required: ["hostId", "command"],
        },
        // Worst-case metadata; read-only diagnostics are downgraded by the SSH shell-policy guard.
        isWrite: true,
        riskLevel: "high",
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
            path: {
              type: "string",
              description: "Script path relative to the skill directory",
            },
            hostId: { type: "string", description: "Bound SSH host id or name" },
            args: {
              type: "array",
              items: { type: "string" },
              description: "Optional CLI arguments passed to the script",
            },
          },
          required: ["skill", "path", "hostId"],
        },
        isWrite: true,
        riskLevel: "high",
      });
    }

    if (bound.some((h) => h.sftpEnabled)) {
      tools.push(
        {
          name: "ssh_download_file",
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
          riskLevel: "low",
        },
        {
          name: "ssh_upload_file",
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
      const boundIds = [...all.values()]
        .filter((h) => h.enabled && this.isHostBoundToAgent(h, agentId))
        .map((h) => h.id);
      throw new NangoError("NOT_FOUND", `SSH host not found or disabled: '${hostRef}'`, {
        ...(boundIds.length > 0 ? { hint: `Available hostIds: ${boundIds.join(", ")}` } : {}),
      });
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
      const res = await this.opts.pool.execCommand(target, auth, command, {
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
      });
      return { hostId: host.id, host: host.host, ...res };
    }

    if (toolName === "run_skill_script_on_ssh") {
      const skillRef = String(input.skill ?? "").trim();
      const filename = String(input.path ?? "")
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
      const res = await this.opts.pool.execCommand(target, auth, interpreterCmd, {
        timeoutMs: ctx.timeoutMs,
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

    if (toolName === "ssh_download_file" || toolName === "ssh_upload_file") {
      if (!host.sftpEnabled) {
        throw new NangoError("POLICY_DENIED", `SFTP is disabled on SSH host '${host.id}'.`);
      }
      const remotePath = String(input.remotePath ?? "").trim();
      const localRaw = String(input.path ?? "").trim();
      if (!remotePath || !localRaw) {
        throw new NangoError("INVALID_STATE", "Both path and remotePath are required.");
      }
      const localPath = this.resolveLocalPath(localRaw, ctx);
      if (toolName === "ssh_download_file") {
        const res = await this.opts.pool.pullFile(target, auth, remotePath, localPath, {
          signal: ctx.signal,
        });
        return { hostId: host.id, remotePath, localPath, ...res };
      }
      const res = await this.opts.pool.pushFile(target, auth, localPath, remotePath, {
        signal: ctx.signal,
      });
      return { hostId: host.id, localPath, remotePath, ...res };
    }

    throw new NangoError("NOT_FOUND", `Unknown SSH tool: '${toolName}'`);
  }
}
