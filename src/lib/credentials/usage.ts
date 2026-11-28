import "server-only";

import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";

import { db } from "@/lib/db";
import {
  BuiltinAgentTable,
  BuiltinAgentToolTable,
  DataSourceTable,
  EvalSuiteTable,
  McpServerTable,
  SafetyPolicyTable,
  ScheduleTable,
  SshServerTable,
  UserTable,
  WebAutoSuiteTable,
} from "@/lib/db/schema";

export interface CredentialUsageBlocker {
  resource: string;
  count: number;
  label: string;
}

function addCount(map: Map<string, number>, id: string | null | undefined, n: number): void {
  if (!id || n <= 0) return;
  map.set(id, (map.get(id) ?? 0) + n);
}

/** Extract distinct credential IDs referenced by a `web_auto_suite.variables` JSONB map. */
function extractWebAutoSuiteCredentialIds(variables: unknown): Set<string> {
  const seen = new Set<string>();
  if (!variables || typeof variables !== "object") return seen;
  for (const def of Object.values(variables as Record<string, unknown>)) {
    if (
      def &&
      typeof def === "object" &&
      (def as Record<string, unknown>).type === "credential" &&
      typeof (def as Record<string, unknown>).credentialId === "string"
    ) {
      seen.add((def as Record<string, unknown>).credentialId as string);
    }
  }
  return seen;
}

/**
 * Aggregate active reference counts per credential across all explicit consumer tables.
 * Global singleton categories (`search`, `observability`, infra singletons) have no
 * per-credential FK and naturally stay at 0.
 */
export async function getCredentialUsageCounts(): Promise<Map<string, number>> {
  const [
    agents,
    calendars,
    mcps,
    dataSources,
    sshServers,
    schedules,
    evalSuites,
    users,
    policies,
    webAutoSuites,
  ] = await Promise.all([
    db
      .select({
        id: BuiltinAgentTable.credentialId,
        count: sql<number>`count(*)`.mapWith(Number),
      })
      .from(BuiltinAgentTable)
      .groupBy(BuiltinAgentTable.credentialId),
    db
      .select({
        id: BuiltinAgentToolTable.calendarCredentialId,
        count: sql<number>`count(*)`.mapWith(Number),
      })
      .from(BuiltinAgentToolTable)
      .where(isNotNull(BuiltinAgentToolTable.calendarCredentialId))
      .groupBy(BuiltinAgentToolTable.calendarCredentialId),
    db
      .select({
        id: McpServerTable.credentialId,
        count: sql<number>`count(*)`.mapWith(Number),
      })
      .from(McpServerTable)
      .where(isNotNull(McpServerTable.credentialId))
      .groupBy(McpServerTable.credentialId),
    db
      .select({
        id: DataSourceTable.credentialId,
        count: sql<number>`count(*)`.mapWith(Number),
      })
      .from(DataSourceTable)
      .groupBy(DataSourceTable.credentialId),
    db
      .select({
        id: SshServerTable.credentialId,
        count: sql<number>`count(*)`.mapWith(Number),
      })
      .from(SshServerTable)
      .groupBy(SshServerTable.credentialId),
    db
      .select({
        id: ScheduleTable.credentialId,
        count: sql<number>`count(*)`.mapWith(Number),
      })
      .from(ScheduleTable)
      .where(isNotNull(ScheduleTable.credentialId))
      .groupBy(ScheduleTable.credentialId),
    db
      .select({
        id: EvalSuiteTable.credentialId,
        count: sql<number>`count(*)`.mapWith(Number),
      })
      .from(EvalSuiteTable)
      .where(isNotNull(EvalSuiteTable.credentialId))
      .groupBy(EvalSuiteTable.credentialId),
    db
      .select({
        stt: UserTable.sttCredentialId,
        tts: UserTable.ttsCredentialId,
      })
      .from(UserTable)
      .where(isNull(UserTable.deletedAt)),
    db
      .select({ policyConfig: SafetyPolicyTable.policyConfig })
      .from(SafetyPolicyTable)
      .where(eq(SafetyPolicyTable.policyType, "model_eval")),
    db
      .select({ variables: WebAutoSuiteTable.variables })
      .from(WebAutoSuiteTable)
      .where(isNotNull(WebAutoSuiteTable.variables)),
  ]);

  const counts = new Map<string, number>();

  for (const group of [agents, calendars, mcps, dataSources, sshServers, schedules, evalSuites]) {
    for (const row of group) {
      addCount(counts, row.id, row.count);
    }
  }

  for (const user of users) {
    addCount(counts, user.stt, 1);
    addCount(counts, user.tts, 1);
  }

  for (const policy of policies) {
    const cfg = policy.policyConfig as Record<string, unknown> | null;
    if (typeof cfg?.credentialId === "string") {
      addCount(counts, cfg.credentialId, 1);
    }
  }

  for (const suite of webAutoSuites) {
    for (const id of extractWebAutoSuiteCredentialIds(suite.variables)) {
      addCount(counts, id, 1);
    }
  }

  return counts;
}

/**
 * Count every active consumer blocking deletion of a credential.
 * CONTRACT: mirrors the exact 10 consumer categories counted by `getCredentialUsageCounts()`
 * so `usageCount > 0` always corresponds 1:1 with a 409 CONFLICT on DELETE.
 */
export async function getCredentialDeleteBlockers(
  credentialId: string,
): Promise<CredentialUsageBlocker[]> {
  const [
    agentUsage,
    mcpUsage,
    dataSourceUsage,
    sshUsage,
    scheduleUsage,
    evalSuiteUsage,
    calendarUsage,
    voiceUsers,
    policies,
    webAutoSuites,
  ] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(BuiltinAgentTable)
      .where(eq(BuiltinAgentTable.credentialId, credentialId))
      .then((r) => r[0]?.count ?? 0),
    db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(McpServerTable)
      .where(eq(McpServerTable.credentialId, credentialId))
      .then((r) => r[0]?.count ?? 0),
    db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(DataSourceTable)
      .where(eq(DataSourceTable.credentialId, credentialId))
      .then((r) => r[0]?.count ?? 0),
    db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(SshServerTable)
      .where(eq(SshServerTable.credentialId, credentialId))
      .then((r) => r[0]?.count ?? 0),
    db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(ScheduleTable)
      .where(eq(ScheduleTable.credentialId, credentialId))
      .then((r) => r[0]?.count ?? 0),
    db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(EvalSuiteTable)
      .where(eq(EvalSuiteTable.credentialId, credentialId))
      .then((r) => r[0]?.count ?? 0),
    db
      .select({ count: sql<number>`count(*)`.mapWith(Number) })
      .from(BuiltinAgentToolTable)
      .where(eq(BuiltinAgentToolTable.calendarCredentialId, credentialId))
      .then((r) => r[0]?.count ?? 0),
    db
      .select({
        stt: UserTable.sttCredentialId,
        tts: UserTable.ttsCredentialId,
      })
      .from(UserTable)
      .where(
        and(
          isNull(UserTable.deletedAt),
          or(
            eq(UserTable.sttCredentialId, credentialId),
            eq(UserTable.ttsCredentialId, credentialId),
          ),
        ),
      ),
    db
      .select({ policyConfig: SafetyPolicyTable.policyConfig })
      .from(SafetyPolicyTable)
      .where(eq(SafetyPolicyTable.policyType, "model_eval")),
    db
      .select({ variables: WebAutoSuiteTable.variables })
      .from(WebAutoSuiteTable)
      .where(isNotNull(WebAutoSuiteTable.variables)),
  ]);

  let voiceUsage = 0;
  for (const user of voiceUsers) {
    if (user.stt === credentialId) voiceUsage++;
    if (user.tts === credentialId) voiceUsage++;
  }

  let policyUsage = 0;
  for (const policy of policies) {
    const cfg = policy.policyConfig as Record<string, unknown> | null;
    if (cfg?.credentialId === credentialId) policyUsage++;
  }

  let webAutoUsage = 0;
  for (const suite of webAutoSuites) {
    if (extractWebAutoSuiteCredentialIds(suite.variables).has(credentialId)) {
      webAutoUsage++;
    }
  }

  const candidates: CredentialUsageBlocker[] = [
    { resource: "builtin_agent", count: agentUsage, label: "built-in agent(s)" },
    { resource: "mcp_server", count: mcpUsage, label: "MCP server(s)" },
    { resource: "data_source", count: dataSourceUsage, label: "data source(s)" },
    { resource: "ssh_server", count: sshUsage, label: "SSH server(s)" },
    { resource: "schedule", count: scheduleUsage, label: "schedule(s)" },
    { resource: "eval_suite", count: evalSuiteUsage, label: "evaluation suite(s)" },
    { resource: "calendar_binding", count: calendarUsage, label: "calendar tool binding(s)" },
    { resource: "user_voice", count: voiceUsage, label: "user voice setting(s)" },
    { resource: "safety_policy", count: policyUsage, label: "safety policy(ies)" },
    { resource: "web_auto_suite", count: webAutoUsage, label: "web-auto suite(s)" },
  ];

  return candidates.filter((c) => c.count > 0);
}
