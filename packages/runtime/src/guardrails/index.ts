// Centralized Tool Guardrails registration into SecurityGateway (shared across shell, SSH, and future domains).
import type { SecurityGateway } from "@nango/kernel";
import {
  evaluateShellCommandPolicy,
  isBuiltinReadOnlyCommand,
  type SshHostConfig,
  type ToolPolicyRequest,
} from "@nango/shared";

export interface RegisterDefaultGuardsOptions {
  getSshHosts: () => ReadonlyMap<string, SshHostConfig>;
  getAgentSshHosts?: (agentId: string) => readonly string[] | undefined;
}

function findSshHost(
  hosts: ReadonlyMap<string, SshHostConfig>,
  ref: string,
): SshHostConfig | undefined {
  return hosts.get(ref) ?? [...hosts.values()].find((h) => h.name === ref);
}

export function registerDefaultGuards(
  security: SecurityGateway,
  opts: RegisterDefaultGuardsOptions,
): void {
  // Layer 1 (Hard Invariant): SSH host binding + lexical command allow/deny policy (never bypassable).
  security.registerGuard({
    id: "ssh-hard",
    stage: "hard",
    evaluate(req: ToolPolicyRequest) {
      if (
        req.toolName !== "run_ssh_command" &&
        req.toolName !== "run_skill_script_on_ssh" &&
        req.toolName !== "ssh_pull_file" &&
        req.toolName !== "ssh_push_file"
      ) {
        return null;
      }
      const args = (req.args && typeof req.args === "object" ? req.args : {}) as Record<
        string,
        unknown
      >;
      const hostRef = String(args.hostId ?? "").trim();
      if (!hostRef) return { action: "deny", reason: "SSH hostId is required." };

      const host = findSshHost(opts.getSshHosts(), hostRef);
      if (!host || !host.enabled) {
        return { action: "deny", reason: `SSH host '${hostRef}' is not found or disabled.` };
      }

      const bound = opts.getAgentSshHosts?.(req.agentId);
      if (bound && !bound.includes(host.id) && !bound.includes(host.name)) {
        return {
          action: "deny",
          reason: `SSH host '${host.id}' is not bound to agent '${req.agentId}'.`,
        };
      }

      if (req.toolName === "run_ssh_command") {
        const command = String(args.command ?? "");
        const decision = evaluateShellCommandPolicy(command, {
          commandAllow: host.commandAllow,
          commandDeny: host.commandDeny,
        });
        if (!decision.allowed) {
          return {
            action: "deny",
            reason: decision.reason ?? `Command denied by SSH host '${host.id}' policy.`,
          };
        }
      }
      return null;
    },
  });

  // Layer 3 (Policy): Dynamic read-only auto-allow vs mutating approval for SSH and local shell commands.
  security.registerGuard({
    id: "shell-policy",
    stage: "policy",
    evaluate(req: ToolPolicyRequest) {
      if (req.toolName !== "run_ssh_command" && req.toolName !== "run_cmd") {
        return null;
      }
      const args = (req.args && typeof req.args === "object" ? req.args : {}) as Record<
        string,
        unknown
      >;
      const command = String(args.command ?? "");
      if (!command.trim()) return null;

      if (req.toolName === "run_ssh_command") {
        const hostRef = String(args.hostId ?? "").trim();
        const host = findSshHost(opts.getSshHosts(), hostRef);
        const decision = evaluateShellCommandPolicy(command, {
          commandAllow: host?.commandAllow,
          commandDeny: host?.commandDeny,
        });
        if (decision.allowed && decision.readOnly) {
          return null;
        }
        const preview = command.length > 120 ? `${command.slice(0, 117)}...` : command;
        return {
          action: "require_approval",
          reason: `SSH command on '${host?.name ?? hostRef}' requires confirmation: ${preview}`,
        };
      }

      // Local run_cmd: non-read-only commands require approval under default 'auto' mode.
      if (!isBuiltinReadOnlyCommand(command)) {
        const preview = command.length > 120 ? `${command.slice(0, 117)}...` : command;
        return {
          action: "require_approval",
          reason: `Shell command requires confirmation: ${preview}`,
        };
      }
      return null;
    },
  });
}
