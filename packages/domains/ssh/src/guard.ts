// Domain-owned SSH tool policy guards: ssh-hard (host binding + command allow/deny) and ssh-policy (approval).
import {
  evaluateShellCommandPolicy,
  type SshHostConfig,
  type ToolPolicyGuard,
  type ToolPolicyRequest,
} from "@nango/shared";

export interface SshGuardOptions {
  getHosts: () => ReadonlyMap<string, SshHostConfig>;
  getAgentSshHosts?: (agentId: string) => readonly string[] | undefined;
}

function findSshHost(
  hosts: ReadonlyMap<string, SshHostConfig>,
  ref: string,
): SshHostConfig | undefined {
  return hosts.get(ref) ?? [...hosts.values()].find((h) => h.name === ref);
}

export function createSshGuards(opts: SshGuardOptions): ToolPolicyGuard[] {
  return [
    {
      id: "ssh-hard",
      stage: "hard",
      checkpoint: "pretool.resource",
      evaluate(req: ToolPolicyRequest) {
        if (
          req.toolName !== "run_ssh_command" &&
          req.toolName !== "run_skill_script_on_ssh" &&
          req.toolName !== "ssh_download_file" &&
          req.toolName !== "ssh_upload_file"
        ) {
          return null;
        }
        const args = (req.args && typeof req.args === "object" ? req.args : {}) as Record<
          string,
          unknown
        >;
        const hostRef = String(args.hostId ?? "").trim();
        if (!hostRef) return { action: "deny", reason: "SSH hostId is required." };

        const host = findSshHost(opts.getHosts(), hostRef);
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
    },
    {
      id: "ssh-policy",
      stage: "policy",
      checkpoint: "pretool.resource",
      evaluate(req: ToolPolicyRequest) {
        if (req.toolName !== "run_ssh_command") return null;
        const args = (req.args && typeof req.args === "object" ? req.args : {}) as Record<
          string,
          unknown
        >;
        const command = String(args.command ?? "");
        if (!command.trim()) return null;

        const hostRef = String(args.hostId ?? "").trim();
        const host = findSshHost(opts.getHosts(), hostRef);
        const decision = evaluateShellCommandPolicy(command, {
          commandAllow: host?.commandAllow,
          commandDeny: host?.commandDeny,
        });
        if (decision.allowed && decision.readOnly) {
          return { action: "allow" };
        }
        const preview = command.length > 120 ? `${command.slice(0, 117)}...` : command;
        return {
          action: "require_approval",
          reason: `SSH command on '${host?.name ?? hostRef}' requires confirmation: ${preview}`,
        };
      },
    },
  ];
}
