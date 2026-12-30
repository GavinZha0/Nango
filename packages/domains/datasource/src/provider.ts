// Built-in DataSource ToolProvider: describe_data_source, extract_dataset_by_sql, run_skill_sql_on_db.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isWithinRoot } from "@nango/kernel";
import {
  NangoError,
  type CapabilityGrant,
  type DataSourceConfig,
  type PromptBlock,
  type SkillDefinition,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";
import { getDataSourceDriver, type DataSourceAuthMaterial } from "./drivers.js";
import { createDataSourceGuards } from "./guard.js";
import type { ParquetSlotCache } from "./parquet-cache.js";
import { validateSqlAgainstPolicy } from "./policy.js";

export interface DataSourceToolProviderOptions {
  cache: ParquetSlotCache;
  getSources: () => ReadonlyMap<string, DataSourceConfig>;
  getAgentDataSources?: (agentId: string) => readonly string[] | undefined;
  getSkills?: () => ReadonlyMap<string, SkillDefinition>;
  getAgentSkills?: (agentId: string) => readonly string[] | undefined;
  isPathBlocked?: (filePath: string) => boolean;
  resolveAuth: (credentialRef: string, userId?: string) => DataSourceAuthMaterial | null;
}

export function formatAvailableDataSourcesPrompt(sources: readonly DataSourceConfig[]): string {
  const active = sources.filter((s) => s.enabled);
  if (active.length === 0) return "";
  const lines = [
    "## Available Data Sources",
    "Use `describe_data_source` to inspect tables/columns before querying, and `extract_dataset_by_sql` to extract data into a local Parquet dataset (`./tmp/data/<dataset>/`) with a bounded row preview.",
  ];
  for (const s of active) {
    const flags = [
      s.provider,
      s.readOnly ? "read-only" : "read-write",
      ...(s.tableAllowlist.length > 0 ? [`allow:${s.tableAllowlist.length} tables`] : []),
      ...(s.tableDenylist.length > 0 ? [`deny:${s.tableDenylist.length} tables`] : []),
    ];
    const desc = s.description?.trim() ? ` — ${s.description.trim()}` : "";
    lines.push(`- \`${s.id}\` (${s.name}, ${flags.join(", ")})${desc}`);
  }
  return lines.join("\n");
}

export class DataSourceToolProvider implements ToolProvider {
  readonly namespace = "datasource";
  private readonly opts: DataSourceToolProviderOptions;

  constructor(opts: DataSourceToolProviderOptions) {
    this.opts = opts;
  }

  guards() {
    return createDataSourceGuards({
      getSources: this.opts.getSources,
      getAgentDataSources: this.opts.getAgentDataSources,
    });
  }

  private resolveBoundSources(caps: CapabilityGrant): DataSourceConfig[] {
    const refs = caps.dataSources ?? [];
    if (refs.length === 0) return [];
    const all = this.opts.getSources();
    const out: DataSourceConfig[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const found = all.get(ref) ?? [...all.values()].find((s) => s.name === ref);
      if (found && found.enabled && !seen.has(found.id)) {
        seen.add(found.id);
        out.push(found);
      }
    }
    return out;
  }

  private hasDbSkills(caps: CapabilityGrant): boolean {
    const refs = caps.skills ?? [];
    if (refs.length === 0 || !this.opts.getSkills) return false;
    const skills = this.opts.getSkills();
    for (const ref of refs) {
      const sk = skills.get(ref) ?? [...skills.values()].find((s) => s.name === ref);
      if (sk && sk.scriptsOnDb.length > 0) return true;
    }
    return false;
  }

  promptBlocks(caps: CapabilityGrant): PromptBlock[] {
    const bound = this.resolveBoundSources(caps);
    if (bound.length === 0) return [];
    const lines = [
      "Use `describe_data_source` to inspect tables/columns before querying, and `extract_dataset_by_sql` to extract data into a local Parquet dataset (`./tmp/data/<dataset>/`) with a bounded row preview.",
    ];
    for (const s of bound) {
      const flags = [
        s.provider,
        s.readOnly ? "read-only" : "read-write",
        ...(s.tableAllowlist.length > 0 ? [`allow:${s.tableAllowlist.length} tables`] : []),
        ...(s.tableDenylist.length > 0 ? [`deny:${s.tableDenylist.length} tables`] : []),
      ];
      const desc = s.description?.trim() ? ` — ${s.description.trim()}` : "";
      lines.push(`- \`${s.id}\` (${s.name}, ${flags.join(", ")})${desc}`);
    }
    return [
      {
        id: "datasource.catalog",
        slot: "capabilities",
        placement: "system",
        title: "Available Data Sources",
        text: lines.join("\n"),
        requiresTools: ["describe_data_source", "extract_dataset_by_sql", "run_skill_sql_on_db"],
      },
      {
        id: "data.paths",
        slot: "capabilities",
        placement: "system",
        title: "Extracted Dataset Convention",
        text: "Datasets extracted via `extract_dataset_by_sql` or `run_skill_sql_on_db` are stored as Parquet files and mounted read-only into `run_code` / `run_skill_script` at `./tmp/data/<datasetName>/part-001.parquet` when passed in `datasets[]`.",
        requiresTools: ["extract_dataset_by_sql", "run_skill_sql_on_db"],
        requiresAllTools: ["run_code"],
      },
    ];
  }

  async listTools(caps: CapabilityGrant): Promise<ToolDefinition[]> {
    const bound = this.resolveBoundSources(caps);
    if (bound.length === 0) return [];

    const tools: ToolDefinition[] = [
      {
        name: "describe_data_source",
        description:
          "Inspect available tables (or columns of a specific table) on a bound data source. Automatically respects table allow/deny policies.",
        inputSchema: {
          type: "object",
          properties: {
            dataSourceId: { type: "string", description: "Bound data source id or name" },
            tableName: {
              type: "string",
              description: "Optional table name to inspect column definitions",
            },
          },
          required: ["dataSourceId"],
        },
        isWrite: false,
        riskLevel: "low",
      },
      {
        name: "extract_dataset_by_sql",
        description:
          "Run a validated single-statement SQL query on a bound data source, stream results into a local Parquet dataset slot (./tmp/data/<datasetName>/), and return a bounded row preview.",
        inputSchema: {
          type: "object",
          properties: {
            dataSourceId: { type: "string", description: "Bound data source id or name" },
            datasetName: {
              type: "string",
              description:
                "Optional target dataset slot name (defaults to <dataSourceId>_<sha256(sql) prefix> so identical queries reuse cache)",
            },
            sql: { type: "string", minLength: 1, description: "Single SQL query to execute" },
            previewLimit: {
              type: "integer",
              minimum: 1,
              maximum: 200,
              description: "Max preview rows returned to chat (default 10, max 200)",
            },
            forceRefresh: {
              type: "boolean",
              description: "Bypass slot cache and re-query the source database",
            },
          },
          required: ["dataSourceId", "sql"],
        },
        // SQL AST hard/policy guards dynamically deny forbidden queries and gate writes for approval.
        isWrite: false,
        riskLevel: "low",
      },
    ];

    if (this.hasDbSkills(caps)) {
      tools.push({
        name: "run_skill_sql_on_db",
        description:
          "Execute a reviewed .sql script declared in a bound skill's scripts-on-db and materialize it into a local Parquet dataset slot.",
        inputSchema: {
          type: "object",
          properties: {
            skill: { type: "string", description: "Skill id or name" },
            path: { type: "string", description: "SQL file path relative to skill directory" },
            dataSourceId: { type: "string", description: "Bound data source id or name" },
            datasetName: {
              type: "string",
              description: "Optional target dataset slot name (defaults to hashed sql slot)",
            },
            previewLimit: { type: "integer", minimum: 1, maximum: 200 },
            forceRefresh: { type: "boolean" },
          },
          required: ["skill", "path", "dataSourceId"],
        },
        isWrite: false,
        riskLevel: "low",
      });
    }

    return tools;
  }

  private isSourceBoundToAgent(source: DataSourceConfig, agentId: string): boolean {
    const bound = this.opts.getAgentDataSources?.(agentId);
    if (!bound) return true;
    return bound.includes(source.id) || bound.includes(source.name);
  }

  private resolveSource(ref: string, agentId: string): DataSourceConfig {
    const all = this.opts.getSources();
    const found = all.get(ref) ?? [...all.values()].find((s) => s.name === ref);
    if (!found || !found.enabled || !this.isSourceBoundToAgent(found, agentId)) {
      throw new NangoError("NOT_FOUND", `Data source not found or disabled: '${ref}'`);
    }
    if (found.provider === "sqlite" && this.opts.isPathBlocked?.(found.database)) {
      throw new NangoError(
        "POLICY_DENIED",
        `SQLite data source '${found.id}' targets a blocked sensitive directory.`,
      );
    }
    return found;
  }

  private resolveAuth(source: DataSourceConfig, userId?: string): DataSourceAuthMaterial | null {
    if (source.provider === "sqlite") return null;
    if (!source.credentialRef) return null;
    return this.opts.resolveAuth(source.credentialRef, userId);
  }

  private async runExtraction(
    source: DataSourceConfig,
    datasetName: string,
    sql: string,
    previewLimit: number,
    forceRefresh: boolean,
    ctx: ToolExecContext,
    forceReadOnly = false,
  ) {
    const policyCheck = validateSqlAgainstPolicy(
      sql,
      source.provider,
      {
        readOnly: forceReadOnly || source.readOnly,
        tableAllowlist: source.tableAllowlist,
        tableDenylist: source.tableDenylist,
      },
      { singleStatement: true },
    );
    if (!policyCheck.ok) {
      throw new NangoError("POLICY_DENIED", policyCheck.reason);
    }

    const driver = getDataSourceDriver(source.provider);
    const auth = this.resolveAuth(source, ctx.userId);
    const result = await this.opts.cache.writeOrReadSlot({
      userId: ctx.userId,
      dataSourceId: source.id,
      datasetName,
      sql,
      maxRows: source.maxRows,
      previewLimit: Math.max(1, Math.min(200, Math.round(previewLimit))),
      forceRefresh,
      stream: () =>
        driver.streamQuery(source, auth, sql, {
          maxRows: source.maxRows,
          timeoutMs: source.timeoutSec * 1000,
          signal: ctx.signal,
        }),
    });

    return {
      dataSourceId: source.id,
      datasetName: result.datasetName,
      virtualPath: result.virtualPath,
      columns: result.columns,
      totalRows: result.totalRows,
      returnedRows: result.returnedRows,
      rows: result.rows,
      truncated: result.truncated,
      cacheHit: result.cacheHit,
      replacedPrior: result.replacedPrior,
    };
  }

  private defaultDatasetName(sourceId: string, sql: string): string {
    const prefix =
      sourceId
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "") || "ds";
    const hash = createHash("sha256").update(sql.trim()).digest("hex").slice(0, 8);
    return `${prefix}_${hash}`;
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;

    const sourceRef = String(input.dataSourceId ?? "").trim();
    if (!sourceRef) throw new NangoError("INVALID_STATE", "dataSourceId is required.");
    const source = this.resolveSource(sourceRef, ctx.agentId);

    if (toolName === "describe_data_source") {
      const driver = getDataSourceDriver(source.provider);
      const auth = this.resolveAuth(source, ctx.userId);
      const tableName =
        typeof input.tableName === "string" && input.tableName.trim()
          ? input.tableName.trim()
          : undefined;
      return await driver.describeSchema(source, auth, tableName);
    }

    if (toolName === "extract_dataset_by_sql") {
      const sql = String(input.sql ?? "");
      if (!sql.trim()) {
        throw new NangoError("INVALID_STATE", "sql is required.");
      }
      const datasetName =
        typeof input.datasetName === "string" && input.datasetName.trim()
          ? input.datasetName.trim()
          : this.defaultDatasetName(source.id, sql);
      const previewLimit = typeof input.previewLimit === "number" ? input.previewLimit : 10;
      const forceRefresh = Boolean(input.forceRefresh);
      return await this.runExtraction(source, datasetName, sql, previewLimit, forceRefresh, ctx);
    }

    if (toolName === "run_skill_sql_on_db") {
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
      if (!skill.scriptsOnDb.includes(filename)) {
        throw new NangoError(
          "POLICY_DENIED",
          `Script '${filename}' is not declared in scripts-on-db of skill '${skill.id}'.`,
        );
      }
      const absPath = join(skill.dirPath, filename);
      if (!isWithinRoot(skill.dirPath, absPath) || !existsSync(absPath)) {
        throw new NangoError("NOT_FOUND", `SQL script not found: '${filename}'`);
      }
      const rawBytes = readFileSync(absPath);
      const scriptSha256 = createHash("sha256").update(rawBytes).digest("hex");
      const sql = rawBytes.toString("utf8");
      const datasetName =
        typeof input.datasetName === "string" && input.datasetName.trim()
          ? input.datasetName.trim()
          : this.defaultDatasetName(source.id, sql);
      const previewLimit = typeof input.previewLimit === "number" ? input.previewLimit : 10;
      const forceRefresh = Boolean(input.forceRefresh);
      const extracted = await this.runExtraction(
        source,
        datasetName,
        sql,
        previewLimit,
        forceRefresh,
        ctx,
        true,
      );
      return { ...extracted, skill: skill.id, script: filename, scriptSha256 };
    }

    throw new NangoError("NOT_FOUND", `Unknown DataSource tool: '${toolName}'`);
  }
}
