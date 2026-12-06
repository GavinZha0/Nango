/**
 * GET   /api/admin/guardrails — read security posture, safety policies, runtime status, and interception logs.
 * PATCH /api/admin/guardrails — update global guardrail configs or safety policy rules.
 */

import "server-only";

import { NextResponse } from "next/server";
import { desc, eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import vm from "node:vm";

import { db } from "@/lib/db";
import {
  SafetyInterceptionLogTable,
  SafetyPolicyTable,
  ConfigTable,
  EntityRunTable,
  BuiltinAgentTable,
  UserTable,
} from "@/lib/db/schema";
import { withAdmin, ApiError } from "@/lib/http/route-handlers";
import { parseBody } from "@/lib/http/validation";
import {
  getGuardrailConfigCache,
  invalidateGuardrailCache,
  loadAllGuardrailConfigs,
  generateCustomRuleName,
  DEFAULT_SAFETY_POLICIES,
} from "@/lib/agent-pipeline/guardrail-service";
import { getConfigNumber, loadAllConfigs } from "@/lib/config";
import { getConfiguredSandboxMode } from "@/lib/sandbox/registry.server";
import { isLocalShellEnabled } from "@/lib/local-shell/executor.server";

const ROUTE = "/api/admin/guardrails";

// GET handler — load posture, rules, runtime status, and logs with robust fallback.
export const GET = withAdmin(ROUTE, async () => {
  try {
    await loadAllGuardrailConfigs();
  } catch (err) {
    console.warn("[guardrails] loadAllGuardrailConfigs error:", err);
  }

  const cache = getGuardrailConfigCache();

  // Load guardrail.* config keys directly from DB
  const configsMap: Record<string, string> = {};
  try {
    const rows = await db
      .select({ key: ConfigTable.key, value: ConfigTable.value })
      .from(ConfigTable);
    for (const row of rows) {
      if (row.key.startsWith("guardrail.")) {
        configsMap[row.key] = row.value;
      }
    }
  } catch (err) {
    console.warn("[guardrails] configs query error:", err);
  }

  // Robust query for recent audit interception logs
  let interceptionEvents: unknown[] = [];
  try {
    interceptionEvents = await db
      .select({
        id: SafetyInterceptionLogTable.id,
        runId: SafetyInterceptionLogTable.runId,
        userId: SafetyInterceptionLogTable.userId,
        stage: SafetyInterceptionLogTable.stage,
        category: SafetyInterceptionLogTable.category,
        policyId: SafetyInterceptionLogTable.policyId,
        policyName: SafetyInterceptionLogTable.policyName,
        policyType: SafetyInterceptionLogTable.policyType,
        toolName: SafetyInterceptionLogTable.toolName,
        action: SafetyInterceptionLogTable.action,
        severity: SafetyInterceptionLogTable.severity,
        payload: SafetyInterceptionLogTable.payload,
        createdAt: SafetyInterceptionLogTable.createdAt,
        agentName: sql<string | null>`COALESCE(
          ${BuiltinAgentTable.name},
          ${EntityRunTable.entityId},
          ${SafetyInterceptionLogTable.payload}->>'agentId',
          ${SafetyInterceptionLogTable.payload}->>'agent_id'
        )`,
        userName: sql<string | null>`COALESCE(
          ${UserTable.name},
          ${UserTable.email},
          ${SafetyInterceptionLogTable.userId}
        )`,
      })
      .from(SafetyInterceptionLogTable)
      .leftJoin(EntityRunTable, eq(SafetyInterceptionLogTable.runId, EntityRunTable.id))
      .leftJoin(
        BuiltinAgentTable,
        sql`${BuiltinAgentTable.id}::text = ${EntityRunTable.entityId} OR ${BuiltinAgentTable.id}::text = (${SafetyInterceptionLogTable.payload}->>'agentId')`,
      )
      .leftJoin(
        UserTable,
        sql`(${SafetyInterceptionLogTable.userId} IS NOT NULL AND ${SafetyInterceptionLogTable.userId} = ${UserTable.id}::text) OR (${EntityRunTable.ownerId} = ${UserTable.id})`,
      )
      .orderBy(desc(SafetyInterceptionLogTable.createdAt))
      .limit(50);
  } catch (err) {
    console.warn("[guardrails] SafetyInterceptionLogTable query fallback:", err);
  }

  let interceptions24h: number | null = null;
  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [countRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(SafetyInterceptionLogTable)
      .where(gte(SafetyInterceptionLogTable.createdAt, since));
    if (countRow && typeof countRow.count === "number") {
      interceptions24h = countRow.count;
    }
  } catch (err) {
    console.warn("[guardrails] SafetyInterceptionLogTable 24h count fallback:", err);
  }

  // Fallback to default baseline policies if DB policies are empty/uninitialized
  const effectivePolicies =
    cache.safetyPolicies.length > 0
      ? cache.safetyPolicies
      : DEFAULT_SAFETY_POLICIES.map((p, index) => ({
          id: index + 1,
          ...p,
          description: p.description ?? null,
          createdBy: null,
          createdAt: new Date(),
          updatedBy: null,
          updatedAt: new Date(),
        }));

  const runtimeStatus = {
    sandboxMode: getConfiguredSandboxMode(),
    localShellEnabled: isLocalShellEnabled(),
    approvalTimeoutSeconds: getConfigNumber("agent.approval_timeout", 1800),
    isDesktop: process.env.NANGO_DESKTOP === "1",
  };

  return NextResponse.json({
    configs: configsMap,
    safetyPolicies: effectivePolicies,
    interceptionLogs: interceptionEvents,
    interceptions24h,
    runtimeStatus,
  });
});

// PATCH schema validation
const patchSchema = z
  .object({
    configs: z
      .array(
        z.object({
          key: z.string().regex(/^guardrail\.[a-zA-Z0-9_.-]+$/, "Config key must start with guardrail."),
          value: z.string(),
        }),
      )
      .optional(),

    safetyPolicy: z
      .object({
        id: z.number().optional(),
        name: z.string().nullable().optional(),
        displayName: z.string().min(1),
        description: z.string().nullable().optional(),
        category: z.enum([
          "input_injection",
          "output_redaction",
          "secret_leak",
          "topic_guard",
          "model_eval",
        ]),
        policyType: z.enum(["regex", "model_eval", "keyword_list"]).default("regex"),
        action: z.enum(["redact", "block", "warn"]).default("redact"),
        severity: z.enum(["low", "medium", "high", "critical"]).default("medium"),
        scope: z.enum(["global", "input", "output"]).default("global"),
        enabled: z.boolean().default(true),
        policyConfig: z.record(z.string(), z.unknown()).default({}),
      })
      .optional(),

    deletePolicyId: z.number().optional(),
  })
  .strict();

export const PATCH = withAdmin(ROUTE, async ({ req, session }) => {
  const body = await parseBody(req, patchSchema);
  const userId = session.user.id;

  try {
    // 1. Update global config key-values if provided (upsert — key may not exist yet for guardrail.* keys)
    if (body.configs && body.configs.length > 0) {
      for (const item of body.configs) {
        const [existing] = await db
          .select({ id: ConfigTable.id })
          .from(ConfigTable)
          .where(eq(ConfigTable.key, item.key))
          .limit(1);
        if (existing) {
          await db
            .update(ConfigTable)
            .set({ value: item.value, updatedBy: userId, updatedAt: new Date() })
            .where(eq(ConfigTable.key, item.key));
        } else {
          // Insert new guardrail config key on first toggle
          await db.insert(ConfigTable).values({
            key: item.key,
            value: item.value,
            valueType: "boolean",
            description: `Guardrail toggle: ${item.key}`,
            updatedBy: userId,
          });
        }
      }
      // Reload the in-process config cache so toggled guardrails take effect immediately
      await loadAllConfigs();
    }

    // 2. Upsert Safety Policy if provided
    if (body.safetyPolicy) {
      const p = body.safetyPolicy;

      // Prompt injection detection only applies to user input.
      if (p.category === "input_injection" && p.scope !== "input") {
        throw new ApiError(
          "BAD_REQUEST",
          400,
          "Prompt injection policies must use 'input' scope",
        );
      }

      // Streaming output redaction only supports `redact`; reject block/warn on output/global policies.
      if (
        p.policyType !== "model_eval" &&
        (p.scope === "output" || p.scope === "global") &&
        p.action !== "redact"
      ) {
        throw new ApiError(
          "BAD_REQUEST",
          400,
          "Output and global safety policies only support the 'redact' action",
        );
      }

      let normalizedConfig: Record<string, unknown> = { ...p.policyConfig };

      if (p.policyType === "keyword_list") {
        const rawKeywords = normalizedConfig.keywords;
        const list = Array.isArray(rawKeywords)
          ? rawKeywords.filter((v): v is string => typeof v === "string")
          : typeof rawKeywords === "string"
            ? rawKeywords.split(/[,\r\n]+/)
            : [];
        const keywords = Array.from(new Set(list.map((s) => s.trim()).filter((s) => s.length > 0)));
        if (keywords.length === 0) {
          throw new ApiError(
            "BAD_REQUEST",
            400,
            "Keyword list policy must include at least one keyword",
          );
        }
        normalizedConfig = {
          ...normalizedConfig,
          keywords,
        };
      }

      // Validate regex pattern against ReDoS if it's a regex policy
      if (p.policyType === "regex" && normalizedConfig.pattern) {
        try {
          const testText = "a".repeat(100000) + "X!"; // Dummy long string that might trigger catastrophic backtracking
          const context = vm.createContext({ text: testText });
          const script = new vm.Script(`new RegExp(${JSON.stringify(normalizedConfig.pattern)}, 'gi').test(text)`);
          script.runInContext(context, { timeout: 100 });
        } catch (err) {
          if (err instanceof Error && err.message.includes("timeout")) {
            throw new ApiError("BAD_REQUEST", 400, `Regex pattern is vulnerable to ReDoS (execution timeout)`);
          } else {
            throw new ApiError("BAD_REQUEST", 400, `Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      if (p.id) {
        await db
          .update(SafetyPolicyTable)
          .set({
            displayName: p.displayName,
            description: p.description,
            category: p.category,
            policyType: p.policyType,
            action: p.action,
            severity: p.severity,
            scope: p.scope,
            enabled: p.enabled,
            policyConfig: normalizedConfig,
            updatedBy: userId,
            updatedAt: new Date(),
          })
          .where(eq(SafetyPolicyTable.id, p.id));
      } else {
        const rawName = p.name?.trim();
        const name = rawName && rawName.length > 0 ? rawName : generateCustomRuleName(p.displayName);
        await db.insert(SafetyPolicyTable).values({
          name,
          displayName: p.displayName,
          description: p.description,
          category: p.category,
          policyType: p.policyType,
          action: p.action,
          severity: p.severity,
          scope: p.scope,
          enabled: p.enabled,
          policyConfig: normalizedConfig,
          createdBy: userId,
          updatedBy: userId,
        });
      }
    }

    // 3. Delete policy if requested
    if (body.deletePolicyId) {
      await db.delete(SafetyPolicyTable).where(eq(SafetyPolicyTable.id, body.deletePolicyId));
    }

    // Invalidate in-process cache so all workers pick up changes immediately
    invalidateGuardrailCache();
    await loadAllGuardrailConfigs();

    return NextResponse.json({ success: true });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error("[guardrails] PATCH error:", err);
    throw new ApiError(
      "INTERNAL",
      500,
      `Failed to save guardrail updates: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
});
