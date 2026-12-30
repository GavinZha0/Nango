// Domain-owned DataSource tool policy guards: sql-hard (binding + AST policy) and sql-policy (write approval).
import type { DataSourceConfig, ToolPolicyGuard, ToolPolicyRequest } from "@nango/shared";
import { validateSqlAgainstPolicy } from "./policy.js";

export interface DataSourceGuardOptions {
  getSources: () => ReadonlyMap<string, DataSourceConfig>;
  getAgentDataSources?: (agentId: string) => readonly string[] | undefined;
}

function findDataSource(
  sources: ReadonlyMap<string, DataSourceConfig>,
  ref: string,
): DataSourceConfig | undefined {
  return sources.get(ref) ?? [...sources.values()].find((s) => s.name === ref);
}

export function createDataSourceGuards(opts: DataSourceGuardOptions): ToolPolicyGuard[] {
  return [
    {
      id: "sql-hard",
      stage: "hard",
      checkpoint: "pretool.resource",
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
        const source = findDataSource(opts.getSources(), ref);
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
    },
    {
      id: "sql-policy",
      stage: "policy",
      checkpoint: "pretool.resource",
      evaluate(req: ToolPolicyRequest) {
        if (req.toolName !== "extract_dataset_by_sql") return null;
        const args = (req.args && typeof req.args === "object" ? req.args : {}) as Record<
          string,
          unknown
        >;
        const ref = String(args.dataSourceId ?? "").trim();
        const source = findDataSource(opts.getSources(), ref);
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
    },
  ];
}
