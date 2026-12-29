// Centralized Tool Guardrails registration into SecurityGateway (shared across shell, SSH, and SQL domains).
import { validateSqlAgainstPolicy } from "@nango/domain-datasource";
import { scanPythonCode } from "@nango/domain-sandbox";
import type { SecurityGateway } from "@nango/kernel";
import {
  evaluateShellCommandPolicy,
  isBuiltinReadOnlyCommand,
  type DataSourceConfig,
  type SshHostConfig,
  type ToolPolicyRequest,
} from "@nango/shared";

export interface RegisterDefaultGuardsOptions {
  getSshHosts: () => ReadonlyMap<string, SshHostConfig>;
  getAgentSshHosts?: (agentId: string) => readonly string[] | undefined;
  getDataSources?: () => ReadonlyMap<string, DataSourceConfig>;
  getAgentDataSources?: (agentId: string) => readonly string[] | undefined;
  getSandboxMode?: () => string;
}

function findSshHost(
  hosts: ReadonlyMap<string, SshHostConfig>,
  ref: string,
): SshHostConfig | undefined {
  return hosts.get(ref) ?? [...hosts.values()].find((h) => h.name === ref);
}

function findDataSource(
  sources: ReadonlyMap<string, DataSourceConfig>,
  ref: string,
): DataSourceConfig | undefined {
  return sources.get(ref) ?? [...sources.values()].find((s) => s.name === ref);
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
          return { action: "allow" };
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

  // Layer 1 (Hard Invariant): Python static security scan for offline WASM sandbox scripts.
  security.registerGuard({
    id: "sandbox-hard",
    stage: "hard",
    evaluate(req: ToolPolicyRequest) {
      if (req.toolName !== "run_code") return null;
      if (opts.getSandboxMode?.() === "opensandbox") return null;
      const args = (req.args && typeof req.args === "object" ? req.args : {}) as Record<
        string,
        unknown
      >;
      if (args.language === "javascript") return null;
      const code = String(args.code ?? "");
      const scan = scanPythonCode(code);
      if (!scan.ok) {
        return {
          action: "deny",
          reason: scan.reason ?? "Sandbox script rejected by static security scan.",
        };
      }
      return null;
    },
  });

  // Layer 1 (Hard Invariant): SQL AST single-statement, readOnly, and table allow/deny enforcement.
  if (opts.getDataSources) {
    const getSources = opts.getDataSources;
    security.registerGuard({
      id: "sql-hard",
      stage: "hard",
      evaluate(req: ToolPolicyRequest) {
        if (
          req.toolName !== "describe_data_source" &&
          req.toolName !== "extract_dataset_by_sql" &&
          req.toolName !== "run_skill_sql_on_db"
        ) {
          return null;
        }
        const args = (req.args && typeof req.args === "object" ? req.args : {}) as Record<
          string,
          unknown
        >;
        const ref = String(args.dataSourceId ?? "").trim();
        if (!ref) return { action: "deny", reason: "dataSourceId is required." };
        const source = findDataSource(getSources(), ref);
        if (!source || !source.enabled) {
          return { action: "deny", reason: `Data source '${ref}' is not found or disabled.` };
        }
        const bound = opts.getAgentDataSources?.(req.agentId);
        if (bound && !bound.includes(source.id) && !bound.includes(source.name)) {
          return {
            action: "deny",
            reason: `Data source '${source.id}' is not bound to agent '${req.agentId}'.`,
          };
        }
        if (req.toolName === "extract_dataset_by_sql") {
          const sql = String(args.sql ?? "");
          const check = validateSqlAgainstPolicy(
            sql,
            source.provider,
            {
              readOnly: source.readOnly,
              tableAllowlist: source.tableAllowlist,
              tableDenylist: source.tableDenylist,
            },
            { singleStatement: true },
          );
          if (!check.ok) {
            return { action: "deny", reason: check.reason };
          }
        }
        return null;
      },
    });

    // Layer 3 (Policy): Write SQL on read-write data sources triggers HITL approval under 'auto'.
    security.registerGuard({
      id: "sql-policy",
      stage: "policy",
      evaluate(req: ToolPolicyRequest) {
        if (req.toolName !== "extract_dataset_by_sql") return null;
        const args = (req.args && typeof req.args === "object" ? req.args : {}) as Record<
          string,
          unknown
        >;
        const ref = String(args.dataSourceId ?? "").trim();
        const source = findDataSource(getSources(), ref);
        if (!source) return null;
        const sql = String(args.sql ?? "");
        const check = validateSqlAgainstPolicy(
          sql,
          source.provider,
          {
            readOnly: false,
            tableAllowlist: source.tableAllowlist,
            tableDenylist: source.tableDenylist,
          },
          { singleStatement: true },
        );
        if (check.ok && check.isWrite) {
          const preview = sql.length > 120 ? `${sql.slice(0, 117)}...` : sql;
          return {
            action: "require_approval",
            reason: `Write SQL on '${source.name}' requires confirmation: ${preview}`,
          };
        }
        return null;
      },
    });
  }

  // SECURITY: Protect shared MEMORY.md from unattended or tainted-run prompt injection writes.
  security.registerGuard({
    id: "memory-poisoning",
    stage: "policy",
    evaluate(req: ToolPolicyRequest) {
      if (req.toolName !== "memory") return null;
      const args = (req.args && typeof req.args === "object" ? req.args : {}) as Record<
        string,
        unknown
      >;
      const action = String(args.action ?? "");
      const target = args.target === "user" ? "user" : "memory";
      if (action === "read" || target !== "memory") return null;
      if (req.unattended) {
        return {
          action: "require_approval",
          reason: "Shared memory (MEMORY.md) writes in unattended runs require human approval.",
        };
      }
      if (req.tainted) {
        return {
          action: "require_approval",
          reason:
            "Shared memory (MEMORY.md) writes after ingesting untrusted external data require human approval.",
        };
      }
      return null;
    },
  });
}
