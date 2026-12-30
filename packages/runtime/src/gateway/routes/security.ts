// Security map, audit, guardrails config (policies.yaml), and privacy rule test routes.
import {
  GuardrailsConfigSchema,
  PRIVACY_PRESET_SPECS,
  PrivacyRuleConfigSchema,
  PrivacyScopeSchema,
  SECURITY_CHECKPOINT_MAP,
  isNangoError,
  type SecurityCheckpointId,
} from "@nango/shared";
import type { Hono } from "hono";
import { z } from "zod";
import { describeSecurityMap } from "../../guardrails/map.js";
import { testPrivacyRules } from "../../guardrails/privacy.js";
import { getPoliciesFileVersion, saveGuardrailsConfig } from "../../workspace/writer.js";
import type { GatewayRouteContext } from "../server.js";

const PutGuardrailsBodySchema = z.object({
  guardrails: GuardrailsConfigSchema,
  version: z.string().optional(),
});

const TestPrivacyBodySchema = z.object({
  sampleText: z.string().max(16_000),
  rule: PrivacyRuleConfigSchema.optional(),
  rules: z.array(PrivacyRuleConfigSchema).optional(),
  scope: PrivacyScopeSchema.optional(),
});

export function registerSecurityRoutes(app: Hono, ctx: GatewayRouteContext): void {
  app.get("/api/security/map", (c) => {
    const identity = ctx.getRequestIdentity(c);
    const isAdmin = identity?.role === "admin";
    const userId = isAdmin ? undefined : ctx.getRequestUserId(c);
    const map = describeSecurityMap({
      kernel: ctx.kernel,
      workspace: ctx.workspace,
      config: ctx.config,
      userId,
    });
    return c.json({
      ...map,
      role: identity?.role ?? "member",
      readOnly: !isAdmin,
    });
  });

  app.get("/api/security/audit", (c) => {
    const identity = ctx.getRequestIdentity(c);
    const isAdmin = identity?.role === "admin";
    const requestedNodeId = c.req.query("nodeId")?.trim() || undefined;
    const nodeId =
      requestedNodeId && SECURITY_CHECKPOINT_MAP.has(requestedNodeId as SecurityCheckpointId)
        ? (requestedNodeId as SecurityCheckpointId)
        : undefined;
    const action = c.req.query("action")?.trim() || undefined;
    const since = c.req.query("since")?.trim() || undefined;
    const limitRaw = Number(c.req.query("limit") ?? 100);
    const limit = Number.isFinite(limitRaw)
      ? Math.max(1, Math.min(500, Math.floor(limitRaw)))
      : 100;

    // SECURITY: Members may only inspect security audit events belonging to their own sessions.
    const userId = isAdmin ? c.req.query("userId")?.trim() || undefined : ctx.getRequestUserId(c);

    const events = ctx.kernel.store.history.listSecurityEvents({
      userId,
      nodeId,
      action,
      since,
      limit,
    });

    return c.json({
      events,
      role: identity?.role ?? "member",
      readOnly: !isAdmin,
    });
  });

  app.get("/api/security/guardrails", (c) => {
    const identity = ctx.getRequestIdentity(c);
    const isAdmin = identity?.role === "admin";
    const snapshot = ctx.workspace.getSnapshot();
    const version = getPoliciesFileVersion(snapshot.rootDir);
    return c.json({
      guardrails: snapshot.policies.guardrails,
      version,
      presets: PRIVACY_PRESET_SPECS,
      role: identity?.role ?? "member",
      readOnly: !isAdmin,
    });
  });

  app.put("/api/security/guardrails", async (c) => {
    const identity = ctx.getRequestIdentity(c);
    if (identity?.role !== "admin") {
      return c.json(
        { code: "POLICY_DENIED", error: "Admin role required to edit guardrails" },
        403,
      );
    }
    const parsed = PutGuardrailsBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          code: "INVALID_STATE",
          error: parsed.error.issues[0]?.message ?? "Invalid guardrails payload",
        },
        400,
      );
    }
    try {
      const rootDir = ctx.workspace.getSnapshot().rootDir;
      const saved = saveGuardrailsConfig(rootDir, parsed.data.guardrails, parsed.data.version);
      ctx.workspace.reload();
      return c.json(saved);
    } catch (err) {
      const status = isNangoError(err)
        ? err.code === "CONFLICT"
          ? 409
          : err.code === "INVALID_STATE"
            ? 400
            : 500
        : 500;
      return c.json(
        {
          code: isNangoError(err) ? err.code : "INTERNAL",
          error: err instanceof Error ? err.message : String(err),
        },
        status,
      );
    }
  });

  app.post("/api/security/privacy/test", async (c) => {
    const identity = ctx.getRequestIdentity(c);
    if (identity?.role !== "admin") {
      return c.json(
        { code: "POLICY_DENIED", error: "Admin role required to test privacy rules" },
        403,
      );
    }
    const parsed = TestPrivacyBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          code: "INVALID_STATE",
          error: parsed.error.issues[0]?.message ?? "Invalid privacy test payload",
        },
        400,
      );
    }
    try {
      const rules = parsed.data.rule
        ? [parsed.data.rule]
        : (parsed.data.rules ??
          ctx.workspace.getSnapshot().policies.guardrails.sensitive.rules.filter((r) => r.enabled));
      const result = testPrivacyRules({
        sampleText: parsed.data.sampleText,
        rules,
        scope: parsed.data.scope,
      });
      return c.json(result);
    } catch (err) {
      return c.json(
        {
          code: isNangoError(err) ? err.code : "INVALID_STATE",
          error: err instanceof Error ? err.message : String(err),
        },
        400,
      );
    }
  });
}
