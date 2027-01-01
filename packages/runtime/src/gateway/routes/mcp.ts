import { NangoError, createId, toolError, type ToolExecContext } from "@nango/shared";
import type { Hono } from "hono";
import {
  commitStagedSkills,
  stageMcpSkillFiles,
  type ConflictResolution,
} from "../../skills/importer.js";
import type { GatewayRouteContext } from "../server.js";

export function registerMcpRoutes(app: Hono, ctx: GatewayRouteContext): void {
  app.get("/api/mcp/health", (c) => {
    return c.json({ servers: ctx.mcpHub?.getServerHealth() ?? [] });
  });

  app.post("/api/mcp/servers/:id/discover", async (c) => {
    if (!ctx.mcpHub) return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
    const snapshot = await ctx.mcpHub.discoverServer(c.req.param("id"), ctx.getRequestUserId(c));
    return c.json(snapshot);
  });

  app.post("/api/mcp/discover-all", async (c) => {
    if (!ctx.mcpHub?.discoverAll) {
      return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
    }
    const servers = await ctx.mcpHub.discoverAll(ctx.getRequestUserId(c));
    return c.json({ servers });
  });

  app.post("/api/mcp/groups/:id/discover", async (c) => {
    if (!ctx.mcpHub) return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
    const groupId = c.req.param("id");
    const group = ctx.workspace.getSnapshot().toolGroups.get(groupId);
    if (!group) {
      throw new NangoError("NOT_FOUND", `Tool group not found: ${groupId}`);
    }
    const userId = ctx.getRequestUserId(c);
    const settled = await Promise.all(
      group.members.map(async (member) => {
        try {
          const snap = await ctx.mcpHub!.discoverServer(member.serverId, userId);
          const allowed = member.tools?.length ? new Set(member.tools) : null;
          const filtered = snap.tools
            .filter((t) => !allowed || allowed.has(t.rawName) || allowed.has(t.name))
            .map((t) => ({ ...t, serverId: member.serverId }));
          return {
            tools: filtered,
            error:
              snap.health.status === "error"
                ? {
                    serverId: member.serverId,
                    error: snap.health.lastError ?? "Connection failed",
                  }
                : null,
          };
        } catch (err) {
          return {
            tools: [],
            error: {
              serverId: member.serverId,
              error: err instanceof Error ? err.message : String(err),
            },
          };
        }
      }),
    );
    const tools = settled.flatMap((s) => s.tools);
    const errors = settled
      .map((s) => s.error)
      .filter((e): e is NonNullable<typeof e> => e !== null);
    return c.json({ group, tools, errors });
  });

  app.get("/api/mcp/market", (c) => {
    return c.json({ presets: ctx.marketCatalog });
  });

  app.post("/api/mcp/invoke", async (c) => {
    if (!ctx.mcpHub) return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
    const userId = ctx.getRequestUserId(c);
    const body = (await c.req.json().catch(() => ({}))) as {
      serverId?: string;
      toolName?: string;
      args?: unknown;
    };
    if (!body.toolName) {
      return c.json({ code: "INVALID_STATE", error: "toolName is required" }, 400);
    }
    const controller = new AbortController();
    const manualRequestId = createId("req");
    let kind: "result" | "task" = "result";
    let task: unknown;
    // Route Inspector invocation through ToolInvoker with real manualRequestId (no fake taskId).
    const outcome = await ctx.invoker.invoke(
      {
        toolCallId: manualRequestId,
        name: body.toolName,
        args: body.args ?? {},
      },
      {
        origin: "inspector",
        userId,
        agentId: "inspector",
        manualRequestId,
        workingDir: null,
        unattended: false,
        suspendPolicy: "deny",
        signal: controller.signal,
      },
      async (args, execSignal) => {
        const execCtx: ToolExecContext = {
          sessionId: manualRequestId,
          userId,
          taskId: manualRequestId,
          runId: manualRequestId,
          agentId: "inspector",
          workingDir: null,
          unattended: false,
          signal: execSignal,
        };
        if (body.serverId) {
          const callOutcome = await ctx.mcpHub!.callTool(
            body.serverId,
            body.toolName!,
            args,
            execCtx,
          );
          if (callOutcome.kind === "task") {
            kind = "task";
            task = ctx.redactExternal(callOutcome.task);
            return callOutcome.task;
          }
          return callOutcome.result;
        }
        return ctx.mcpHub!.invokeDirect(body.toolName!, args, execCtx);
      },
    );

    if (outcome.kind === "denied" || outcome.kind === "needs_approval") {
      const durationMs = outcome.kind === "denied" ? outcome.durationMs : 0;
      const result = toolError("POLICY_DENIED", outcome.reason).error;
      ctx.kernel.store.history.appendSecurityAuditEvent({
        userId,
        nodeId: outcome.checkpoint ?? "pretool.approval",
        eventType: "policy.denied",
        action: "deny",
        ruleOrGuard: outcome.guardId ?? body.toolName,
        summary: `[origin:inspector] ${outcome.reason}`,
      });
      return c.json(
        { ok: false, kind: "result", result, isError: true, durationMs, manualRequestId },
        403,
      );
    }

    const { output, isError, durationMs } = outcome;
    const result = output.ok ? output.data : output.error;
    const historyItem = body.serverId
      ? ctx.kernel.store.mcpHistory.saveMcpToolHistory({
          userId,
          serverId: body.serverId,
          toolName: body.toolName,
          args: body.args ?? {},
          result,
          isError,
          durationMs,
        })
      : undefined;
    return c.json({
      ok: !isError,
      kind,
      result,
      task,
      isError,
      durationMs,
      manualRequestId,
      historyItem,
    });
  });

  app.post("/api/mcp/servers/:id/resources/read", async (c) => {
    if (!ctx.mcpHub?.readResource) {
      return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
    }
    const body = (await c.req.json().catch(() => ({}))) as { uri?: string };
    if (!body.uri) return c.json({ code: "INVALID_STATE", error: "uri is required" }, 400);
    const result = ctx.redactExternal(
      await ctx.mcpHub.readResource(c.req.param("id"), body.uri, ctx.getRequestUserId(c)),
    );
    return c.json({ result });
  });

  app.post("/api/mcp/servers/:id/prompts/get", async (c) => {
    if (!ctx.mcpHub?.getPrompt) {
      return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      name?: string;
      args?: Record<string, string>;
    };
    if (!body.name) return c.json({ code: "INVALID_STATE", error: "name is required" }, 400);
    const result = ctx.redactExternal(
      await ctx.mcpHub.getPrompt(c.req.param("id"), body.name, body.args, ctx.getRequestUserId(c)),
    );
    return c.json({ result });
  });

  app.get("/api/mcp/servers/:id/tasks", async (c) => {
    if (!ctx.mcpHub?.listServerTasks) {
      return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
    }
    const tasks = ctx.redactExternal(
      await ctx.mcpHub.listServerTasks(c.req.param("id"), ctx.getRequestUserId(c)),
    );
    return c.json({ tasks });
  });

  app.get("/api/mcp/servers/:id/tasks/:taskId", async (c) => {
    if (!ctx.mcpHub?.getTask) {
      return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
    }
    const task = ctx.redactExternal(
      await ctx.mcpHub.getTask(c.req.param("id"), c.req.param("taskId"), ctx.getRequestUserId(c)),
    );
    return c.json({ task });
  });

  app.post("/api/mcp/servers/:id/tasks/:taskId/update", async (c) => {
    if (!ctx.mcpHub?.updateTask) {
      return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      inputResponses?: Parameters<typeof ctx.mcpHub.updateTask>[2];
    };
    const task = ctx.redactExternal(
      await ctx.mcpHub.updateTask(
        c.req.param("id"),
        c.req.param("taskId"),
        body.inputResponses ?? {},
        ctx.getRequestUserId(c),
      ),
    );
    return c.json({ task });
  });

  app.post("/api/mcp/servers/:id/tasks/:taskId/cancel", async (c) => {
    if (!ctx.mcpHub?.cancelTask) {
      return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
    }
    const task = ctx.redactExternal(
      await ctx.mcpHub.cancelTask(
        c.req.param("id"),
        c.req.param("taskId"),
        ctx.getRequestUserId(c),
      ),
    );
    return c.json({ task });
  });

  app.get("/api/mcp/servers/:id/skills", async (c) => {
    if (!ctx.mcpHub?.listSkills) {
      return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
    }
    const listing = await ctx.mcpHub.listSkills(c.req.param("id"), ctx.getRequestUserId(c));
    return c.json(listing);
  });

  app.post("/api/mcp/servers/:id/skills/read", async (c) => {
    if (!ctx.mcpHub?.readSkillFile) {
      return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      skillUri?: string;
      path?: string;
    };
    if (!body.skillUri) {
      return c.json({ code: "INVALID_STATE", error: "skillUri is required" }, 400);
    }
    const result = await ctx.mcpHub.readSkillFile(
      c.req.param("id"),
      body.skillUri,
      body.path,
      ctx.getRequestUserId(c),
    );
    return c.json(result);
  });

  app.post("/api/mcp/servers/:id/skills/install", async (c) => {
    if (!ctx.mcpHub?.downloadSkillFiles) {
      return c.json({ code: "NOT_FOUND", error: "MCP Hub not mounted" }, 503);
    }
    const serverId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as {
      skillUri?: string;
      conflictResolution?: ConflictResolution;
    };
    if (!body.skillUri) {
      return c.json({ code: "INVALID_STATE", error: "skillUri is required" }, 400);
    }
    const downloaded = await ctx.mcpHub.downloadSkillFiles(
      serverId,
      body.skillUri,
      ctx.getRequestUserId(c),
    );
    const staged = stageMcpSkillFiles(serverId, body.skillUri, downloaded.files);
    const result = commitStagedSkills(
      ctx.workspace.rootDir,
      staged,
      ctx.workspace.getSnapshot().skills,
      body.conflictResolution ?? "ask",
    );
    if (result.imported.length > 0) ctx.workspace.reload();
    return c.json(result);
  });

  app.get("/api/mcp/history", (c) => {
    const userId = ctx.getRequestUserId(c);
    const serverId = c.req.query("serverId");
    const toolName = c.req.query("toolName");
    if (!serverId || !toolName) {
      return c.json({ code: "INVALID_STATE", error: "serverId and toolName are required" }, 400);
    }
    return c.json({
      items: ctx.kernel.store.mcpHistory.listMcpToolHistory({ userId, serverId, toolName }),
    });
  });

  app.patch("/api/mcp/history/:id/pin", (c) => {
    const userId = ctx.getRequestUserId(c);
    return c.json(ctx.kernel.store.mcpHistory.toggleMcpToolHistoryPin(c.req.param("id"), userId));
  });

  app.patch("/api/mcp/history/:id", async (c) => {
    const userId = ctx.getRequestUserId(c);
    const body = (await c.req.json().catch(() => ({}))) as {
      result?: unknown;
      isError?: boolean;
      durationMs?: number;
    };
    const result = ctx.redactExternal(body.result);
    ctx.kernel.store.mcpHistory.updateMcpToolHistoryResult(c.req.param("id"), userId, {
      result,
      isError: Boolean(body.isError),
      durationMs: Number(body.durationMs ?? 0),
    });
    return c.json({ ok: true });
  });

  app.delete("/api/mcp/history/:id", (c) => {
    const userId = ctx.getRequestUserId(c);
    ctx.kernel.store.mcpHistory.deleteMcpToolHistory(c.req.param("id"), userId);
    return c.json({ ok: true });
  });

  app.get("/api/mcp/apps/config", (c) => {
    const rawOrigin = ctx.getSandboxOrigin();
    if (!rawOrigin) return c.json({ sandboxOrigin: null });
    try {
      const parsed = new URL(rawOrigin);
      const reqHost = (c.req.header("host") ?? "").split(":")[0]?.trim();
      if (
        reqHost &&
        reqHost !== "127.0.0.1" &&
        reqHost !== "localhost" &&
        (parsed.hostname === "127.0.0.1" || parsed.hostname === "0.0.0.0")
      ) {
        parsed.hostname = reqHost;
      }
      return c.json({ sandboxOrigin: parsed.origin });
    } catch {
      return c.json({ sandboxOrigin: rawOrigin });
    }
  });

  // SECURITY: Proxy view-originated MCP Apps tools/call to the same server, app-visible tools only, via ToolInvoker.
  app.post("/api/mcp/apps/call", async (c) => {
    if (!ctx.mcpHub) {
      throw new NangoError("INVALID_STATE", "MCP hub is not configured.");
    }
    const userId = ctx.getRequestUserId(c);
    const body = (await c.req.json().catch(() => null)) as {
      serverId?: unknown;
      toolName?: unknown;
      args?: unknown;
      sessionId?: unknown;
    } | null;
    if (!body || typeof body.serverId !== "string" || typeof body.toolName !== "string") {
      throw new NangoError("INVALID_STATE", "serverId and toolName are required.");
    }
    const appTool = ctx.mcpHub.getAppTool(body.serverId, body.toolName);
    if (!appTool) {
      throw new NangoError(
        "POLICY_DENIED",
        `Tool '${body.toolName}' is not an app-visible tool on server '${body.serverId}'.`,
      );
    }

    const controller = new AbortController();
    const outcome = await ctx.invoker.invoke(
      {
        toolCallId: `mcpapp_${Date.now()}`,
        name: appTool.namespacedName,
        args: body.args ?? {},
        isWrite: appTool.def.isWrite,
        riskLevel: appTool.def.riskLevel,
      },
      {
        origin: "agent",
        userId,
        agentId: "mcp-app",
        sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
        workingDir: null,
        unattended: false,
        suspendPolicy: "deny",
        signal: controller.signal,
      },
      async (toolArgs, signal) =>
        await ctx.mcpHub!.invokeDirect(appTool.namespacedName, toolArgs, {
          sessionId: typeof body.sessionId === "string" ? body.sessionId : "",
          userId,
          taskId: "",
          runId: "",
          agentId: "mcp-app",
          workingDir: null,
          unattended: false,
          signal,
        }),
    );

    if (outcome.kind === "denied" || outcome.kind === "needs_approval") {
      return c.json({ ok: false, error: outcome.reason }, 403);
    }
    return c.json({ ok: !outcome.isError, result: outcome.output });
  });
}
