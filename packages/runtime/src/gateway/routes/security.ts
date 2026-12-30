// Read-only security map and audit routes (all authenticated users; members scoped to own sessions).
import { SECURITY_CHECKPOINT_MAP, type SecurityCheckpointId } from "@nango/shared";
import type { Hono } from "hono";
import { describeSecurityMap } from "../../guardrails/map.js";
import type { GatewayRouteContext } from "../server.js";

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
}
