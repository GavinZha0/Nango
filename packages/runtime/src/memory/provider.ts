// Built-in Memory ToolProvider: single `manage_memory` tool (add / replace / remove / read) with hard budgets.
import type { KernelStore } from "@nango/kernel";
import {
  DEFAULT_USER_ID,
  NangoError,
  toolError,
  type CapabilityGrant,
  type ToolDefinition,
  type ToolExecContext,
  type ToolPolicyGuard,
  type ToolPolicyRequest,
  type ToolProvider,
} from "@nango/shared";
import type { MemoryScope, MemoryStore, MemoryTarget } from "./store.js";

export interface MemoryToolProviderOptions {
  store: MemoryStore;
  kernelStore?: KernelStore;
  getAgentMemoryScope?: (agentId: string) => MemoryScope | undefined;
}

function parseLocalDayStart(dateStr: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  return Number.isNaN(d.getTime()) ? null : d;
}

function resolveSessionTimeWindow(
  timeRange?: string,
  dateFrom?: string,
  dateTo?: string,
): { fromIso?: string; toIso?: string } {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const addDays = (base: Date, days: number) => {
    const d = new Date(base);
    d.setDate(d.getDate() + days);
    return d;
  };

  if (timeRange === "today") {
    return { fromIso: todayStart.toISOString(), toIso: addDays(todayStart, 1).toISOString() };
  }
  if (timeRange === "yesterday") {
    return { fromIso: addDays(todayStart, -1).toISOString(), toIso: todayStart.toISOString() };
  }
  if (timeRange === "last_7_days") {
    return { fromIso: addDays(todayStart, -7).toISOString() };
  }
  if (timeRange === "last_30_days") {
    return { fromIso: addDays(todayStart, -30).toISOString() };
  }

  let fromIso: string | undefined;
  let toIso: string | undefined;
  if (dateFrom) {
    const start = parseLocalDayStart(dateFrom);
    if (start) fromIso = start.toISOString();
  }
  if (dateTo) {
    const end = parseLocalDayStart(dateTo);
    if (end) toIso = addDays(end, 1).toISOString();
  }
  return { fromIso, toIso };
}

function isSharedMemoryWrite(req: ToolPolicyRequest): boolean {
  if (req.toolName !== "manage_memory") return false;
  const args = (req.args && typeof req.args === "object" ? req.args : {}) as Record<
    string,
    unknown
  >;
  const action = String(args.action ?? "");
  const target = args.target === "user" ? "user" : "memory";
  return action !== "read" && target === "memory";
}

// SECURITY: Protect shared MEMORY.md from prompt-injection poisoning.
// - Tainted writes are enforced at stage='hard' so approvalMode='never' cannot bypass them.
// - Untainted unattended writes stay at stage='policy' so explicit approvalMode='never' agents still work.
export function createMemoryGuards(): ToolPolicyGuard[] {
  return [
    {
      id: "memory-poisoning-hard",
      stage: "hard",
      checkpoint: "pretool.approval",
      evaluate(req: ToolPolicyRequest) {
        if (!isSharedMemoryWrite(req) || !req.tainted) return null;
        return {
          action: "require_approval",
          reason:
            "Shared memory (MEMORY.md) writes after ingesting untrusted external data require human approval.",
        };
      },
    },
    {
      id: "memory-poisoning",
      stage: "policy",
      checkpoint: "pretool.approval",
      evaluate(req: ToolPolicyRequest) {
        if (!isSharedMemoryWrite(req) || !req.unattended) return null;
        return {
          action: "require_approval",
          reason: "Shared memory (MEMORY.md) writes in unattended runs require human approval.",
        };
      },
    },
  ];
}

export class MemoryToolProvider implements ToolProvider {
  readonly namespace = "memory";
  private readonly opts: MemoryToolProviderOptions;

  constructor(opts: MemoryToolProviderOptions) {
    this.opts = opts;
  }

  guards(): ToolPolicyGuard[] {
    return createMemoryGuards();
  }

  async listTools(caps: CapabilityGrant): Promise<ToolDefinition[]> {
    const tools: ToolDefinition[] = [];
    const allowTool = (name: string): boolean => !caps.deniedTools?.includes(name);

    if (allowTool("manage_memory")) {
      tools.push({
        name: "manage_memory",
        description:
          "Read or update persistent cross-session Markdown memory: target='user' for personal preferences/profile (USER.md, max 2000 chars) or target='memory' for durable workspace/agent lessons and patterns (MEMORY.md, max 4000 chars). Writes persist immediately for future sessions without mutating the current session's frozen system prompt. Never store secrets or transient tool errors.",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["add", "replace", "remove", "read"],
              description: "Memory operation to perform",
            },
            target: {
              type: "string",
              enum: ["user", "memory"],
              description: "user = personal USER.md; memory = shared/agent MEMORY.md",
            },
            content: {
              type: "string",
              description: "Concise entry text to add (required for action='add')",
            },
            oldText: {
              type: "string",
              description: "Unique substring to match (required for action='replace' or 'remove')",
            },
            newContent: {
              type: "string",
              description: "Replacement text (required for action='replace')",
            },
          },
          required: ["action", "target"],
        },
        isWrite: false,
        riskLevel: "low",
      });
    }

    if (this.opts.kernelStore) {
      if (allowTool("search_sessions")) {
        tools.push({
          name: "search_sessions",
          description:
            "Search or list the current user's past chat sessions (SQLite FTS5 over user/assistant messages). IMPORTANT: NEVER put time words (e.g. 'yesterday', '昨天', 'today', '今天', 'last week') into `query`; always filter time using `timeRange` or `dateFrom`/`dateTo` and omit `query` when the user asks what was discussed in a time period. Follow up with `read_session_context` to inspect full turns.",
          inputSchema: {
            type: "object",
            properties: {
              query: {
                type: ["string", "null"],
                description:
                  "Optional topic/keyword to search (do NOT include time words like 'yesterday'/'昨天'); omit or pass null to list sessions in the time window",
              },
              timeRange: {
                type: ["string", "null"],
                enum: ["today", "yesterday", "last_7_days", "last_30_days", null],
                description: "Structured relative date filter in local calendar days",
              },
              dateFrom: {
                type: ["string", "null"],
                description: "Optional inclusive start date in YYYY-MM-DD (local time)",
              },
              dateTo: {
                type: ["string", "null"],
                description: "Optional inclusive end date in YYYY-MM-DD (local time)",
              },
              limit: {
                type: ["integer", "null"],
                minimum: 1,
                maximum: 20,
                description: "Maximum number of sessions/hits to return (default 8)",
              },
            },
          },
          isWrite: false,
          riskLevel: "low",
        });
      }

      if (allowTool("read_session_context")) {
        tools.push({
          name: "read_session_context",
          description:
            "Read surrounding user/assistant messages from a past session found by search_sessions.",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string", minLength: 1, description: "Target session ID" },
              eventId: {
                type: ["string", "null"],
                description: "Optional matched eventId to center the window around",
              },
              window: {
                type: ["integer", "null"],
                minimum: 1,
                maximum: 10,
                description: "Number of turns before and after eventId (default 3)",
              },
            },
            required: ["sessionId"],
          },
          isWrite: false,
          riskLevel: "low",
        });
      }
    }

    return tools;
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;

    if (toolName === "search_sessions") {
      if (!this.opts.kernelStore) {
        throw new NangoError("INVALID_STATE", "Session search is unavailable.");
      }
      const query = typeof input.query === "string" ? input.query.trim() || undefined : undefined;
      const timeRange = typeof input.timeRange === "string" ? input.timeRange : undefined;
      const dateFrom = typeof input.dateFrom === "string" ? input.dateFrom : undefined;
      const dateTo = typeof input.dateTo === "string" ? input.dateTo : undefined;
      const { fromIso, toIso } = resolveSessionTimeWindow(timeRange, dateFrom, dateTo);
      const limit = typeof input.limit === "number" ? input.limit : undefined;
      const hits = this.opts.kernelStore.history.searchSessionMessages({
        userId: ctx.userId ?? DEFAULT_USER_ID,
        query,
        fromIso,
        toIso,
        excludeSessionId: ctx.sessionId,
        limit,
      });
      return {
        query: query ?? null,
        timeRange: timeRange ?? null,
        ...(fromIso ? { fromIso } : {}),
        ...(toIso ? { toIso } : {}),
        count: hits.length,
        hits,
      };
    }

    if (toolName === "read_session_context") {
      if (!this.opts.kernelStore) {
        throw new NangoError("INVALID_STATE", "Session search is unavailable.");
      }
      const sessionId = String(input.sessionId ?? "").trim();
      if (!sessionId) throw new NangoError("INVALID_STATE", "sessionId is required.");
      const eventId =
        typeof input.eventId === "string" ? input.eventId.trim() || undefined : undefined;
      const windowSize = typeof input.window === "number" ? input.window : undefined;
      return this.opts.kernelStore.history.getSessionMessageContext({
        userId: ctx.userId ?? DEFAULT_USER_ID,
        sessionId,
        eventId,
        window: windowSize,
      });
    }

    if (toolName !== "manage_memory") {
      throw new NangoError("NOT_FOUND", `Unknown memory tool: '${toolName}'`);
    }
    const action = String(input.action ?? "");
    const target: MemoryTarget = input.target === "user" ? "user" : "memory";
    const memCtx = {
      userId: ctx.userId,
      agentId: ctx.agentId,
      scope: this.opts.getAgentMemoryScope?.(ctx.agentId),
    };

    if (action === "read") {
      return this.opts.store.read(target, memCtx);
    }
    if (action === "add" || action === "replace" || action === "remove") {
      const before = this.opts.store.read(target, memCtx).content;
      const result =
        action === "add"
          ? this.opts.store.add(target, String(input.content ?? ""), memCtx)
          : action === "replace"
            ? this.opts.store.replace(
                target,
                String(input.oldText ?? ""),
                String(input.newContent ?? ""),
                memCtx,
              )
            : this.opts.store.remove(target, String(input.oldText ?? ""), memCtx);
      const after = this.opts.store.read(target, memCtx).content;
      if (this.opts.kernelStore && ctx.runId) {
        this.opts.kernelStore.appendRunEvent(ctx.runId, 0, "memory.updated", {
          target,
          action,
          before,
          after,
          userId: ctx.userId,
          agentId: ctx.agentId,
          taskId: ctx.taskId,
        });
      }
      if (!result.ok) {
        return toolError("INVALID_ARGUMENT", result.message ?? "Memory operation failed.", {
          hint:
            result.error === "MEMORY_BUDGET_EXCEEDED"
              ? "Replace or remove stale entries before adding new ones."
              : "Call memory(action: 'read') to inspect current entries and pass a unique oldText.",
        });
      }
      return {
        target: result.target,
        currentChars: result.currentChars,
        budgetLimit: result.budgetLimit,
        message: result.message,
      };
    }
    throw new NangoError("INVALID_STATE", `Unsupported memory action: '${action}'`);
  }
}
