// REST Executor & Discovery for Agno / Mastra / Dify / Generic HTTP+SSE agent platforms.
import {
  NangoError,
  createId,
  makeExternalAgentKey,
  parseExternalAgentKey,
  type CanonicalEvent,
  type DiscoveredExternalAgent,
  type Executor,
  type ExternalEndpointConfig,
  type ExternalRunRef,
  type RunContext,
} from "@nango/shared";
import { parseSseStream } from "../shared/sse.js";
import { assertSafeOutboundUrl, createSafeFetch } from "@nango/kernel";
import { resolveTemplateUrl, stripTrailingSlash } from "../shared/url.js";

export interface RestExecutorDeps {
  getEndpoint: (endpointId: string) => ExternalEndpointConfig | undefined;
  resolveHeaders: (
    credentialRef: string | undefined,
    userId?: string,
  ) => Promise<Record<string, string>>;
  getLastExternalRef?: (taskId: string) => ExternalRunRef | null;
  getLastSessionExternalRef?: (sessionId: string, agentId: string) => ExternalRunRef | null;
  redact?: (text: string) => string;
  fetchImpl?: typeof fetch;
}

export async function discoverRestEndpoint(
  config: ExternalEndpointConfig,
  deps: Pick<RestExecutorDeps, "resolveHeaders" | "fetchImpl">,
  opts?: { userId?: string; signal?: AbortSignal },
): Promise<DiscoveredExternalAgent[]> {
  const baseUrl = stripTrailingSlash(config.urlTemplate ?? "");
  assertSafeOutboundUrl(baseUrl);
  const fetchImpl = createSafeFetch(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : undefined);
  const authHeaders = await deps.resolveHeaders(config.credentialRef, opts?.userId);
  const preset = config.preset ?? "generic";

  if (preset === "agno") {
    const res = await fetchImpl(`${baseUrl}/agents`, {
      headers: { Accept: "application/json", ...authHeaders },
      signal: opts?.signal,
    });
    if (!res.ok) throw new Error(`Agno /agents discovery failed (${res.status})`);
    const raw = (await res.json()) as Array<{
      id?: string;
      agent_id?: string;
      name?: string;
      description?: string;
      model?: { id?: string; name?: string; provider?: string };
    }>;
    const list = Array.isArray(raw) ? raw : [];
    const allowed = config.agentIds.length > 0 ? new Set(config.agentIds) : null;
    return list
      .filter((a) => {
        const id = a.id ?? a.agent_id;
        return Boolean(id) && (!allowed || allowed.has(id!));
      })
      .map((a) => {
        const id = (a.id ?? a.agent_id)!;
        return {
          key: makeExternalAgentKey(config.id, id),
          endpointId: config.id,
          endpointName: config.name ?? config.id,
          id,
          executorKind: "rest" as const,
          name: a.name?.trim() || id,
          ...(a.description ? { description: a.description } : {}),
          endpoint: `${baseUrl}/agents/${encodeURIComponent(id)}/runs`,
          capabilities: { streaming: true, asyncTasks: false, hitl: false, resume: false },
          raw: a,
        };
      });
  }

  if (preset === "mastra") {
    const res = await fetchImpl(`${baseUrl}/api/agents`, {
      headers: { Accept: "application/json", ...authHeaders },
      signal: opts?.signal,
    });
    if (!res.ok) throw new Error(`Mastra /api/agents discovery failed (${res.status})`);
    const raw = (await res.json()) as Record<string, { name?: string; instructions?: string }>;
    const allowed = config.agentIds.length > 0 ? new Set(config.agentIds) : null;
    return Object.entries(raw ?? {})
      .filter(([id]) => !allowed || allowed.has(id))
      .map(([id, info]) => ({
        key: makeExternalAgentKey(config.id, id),
        endpointId: config.id,
        endpointName: config.name ?? config.id,
        id,
        executorKind: "rest" as const,
        name: info?.name?.trim() || id,
        ...(info?.instructions ? { description: info.instructions.slice(0, 200) } : {}),
        endpoint: `${baseUrl}/api/agents/${encodeURIComponent(id)}/stream`,
        capabilities: { streaming: true, asyncTasks: false, hitl: false, resume: false },
        raw: info,
      }));
  }

  // Dify & Generic REST use explicit agentIds (defaulting to endpoint id when omitted).
  const ids = config.agentIds.length > 0 ? config.agentIds : [config.id];
  return ids.map((id) => ({
    key: makeExternalAgentKey(config.id, id),
    endpointId: config.id,
    endpointName: config.name ?? config.id,
    id,
    executorKind: "rest" as const,
    name: ids.length === 1 && config.name ? config.name : id,
    ...(config.description ? { description: config.description } : {}),
    endpoint: resolveTemplateUrl(baseUrl, id),
    capabilities: { streaming: true, asyncTasks: false, hitl: false, resume: false },
  }));
}

export class RestExecutor implements Executor {
  readonly kind = "rest";
  private readonly deps: RestExecutorDeps;

  constructor(deps: RestExecutorDeps) {
    this.deps = deps;
  }

  async *start(ctx: RunContext, signal: AbortSignal): AsyncIterable<CanonicalEvent> {
    const parsedKey = parseExternalAgentKey(ctx.agentId);
    if (!parsedKey) {
      throw new NangoError("INVALID_STATE", `Invalid REST agent key: '${ctx.agentId}'`);
    }
    const endpointCfg = this.deps.getEndpoint(parsedKey.endpointId);
    if (!endpointCfg || !endpointCfg.enabled) {
      throw new NangoError("NOT_FOUND", `External endpoint '${parsedKey.endpointId}' unavailable`);
    }

    const baseUrl = stripTrailingSlash(endpointCfg.urlTemplate ?? "");
    assertSafeOutboundUrl(baseUrl);
    const preset = endpointCfg.preset ?? "generic";
    const fetchImpl = createSafeFetch(
      this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : undefined,
    );
    const authHeaders = await this.deps.resolveHeaders(endpointCfg.credentialRef, ctx.userId);
    const redact = this.deps.redact ?? ((s: string) => s);

    let seq = 1;
    const makeEvent = <T extends CanonicalEvent["type"]>(
      type: T,
      payload: Extract<CanonicalEvent, { type: T }>["payload"],
      raw?: unknown,
    ): CanonicalEvent =>
      ({
        type,
        runId: ctx.run.id,
        taskId: ctx.task.id,
        sessionId: ctx.sessionId,
        userId: ctx.userId,
        stepNo: 1,
        seq: seq++,
        timestamp: new Date().toISOString(),
        payload,
        ...(raw !== undefined ? { raw } : {}),
      }) as CanonicalEvent;

    yield makeEvent("run.started", {
      executorKind: this.kind,
      agentId: ctx.agentId,
      attemptNo: ctx.run.attemptNo,
    });

    const timeoutSignal = AbortSignal.timeout(endpointCfg.syncTimeoutSec * 1000);
    const combinedSignal = AbortSignal.any([signal, timeoutSignal]);

    let res: Response;
    if (preset === "agno") {
      const runUrl = `${baseUrl}/agents/${encodeURIComponent(parsedKey.agentId)}/runs`;
      const form = new FormData();
      form.set("message", ctx.task.goal);
      form.set("stream", "true");
      if (ctx.task.parentTaskId === null) form.set("session_id", ctx.sessionId);
      res = await fetchImpl(runUrl, {
        method: "POST",
        headers: { Accept: "text/event-stream", ...authHeaders },
        body: form,
        signal: combinedSignal,
      });
    } else if (preset === "mastra") {
      const runUrl = `${baseUrl}/api/agents/${encodeURIComponent(parsedKey.agentId)}/stream`;
      res = await fetchImpl(runUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({
          messages: [{ role: "user", content: ctx.task.goal }],
          threadId: ctx.sessionId,
        }),
        signal: combinedSignal,
      });
    } else if (preset === "dify") {
      const prevRef =
        this.deps.getLastExternalRef?.(ctx.task.id) ??
        (ctx.task.parentTaskId === null
          ? (this.deps.getLastSessionExternalRef?.(ctx.sessionId, ctx.agentId) ?? null)
          : null);
      const runUrl = baseUrl.endsWith("/chat-messages") ? baseUrl : `${baseUrl}/chat-messages`;
      res = await fetchImpl(runUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({
          query: ctx.task.goal,
          inputs: {},
          response_mode: "streaming",
          user: ctx.userId,
          ...(prevRef?.contextId ? { conversation_id: prevRef.contextId } : {}),
        }),
        signal: combinedSignal,
      });
    } else {
      const runUrl = resolveTemplateUrl(baseUrl, parsedKey.agentId);
      res = await fetchImpl(runUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ message: ctx.task.goal, sessionId: ctx.sessionId }),
        signal: combinedSignal,
      });
    }

    if (!res.ok) {
      const errText = (await res.text().catch(() => "")).slice(0, 500);
      throw new Error(`REST agent request failed (${res.status}): ${errText || res.statusText}`);
    }

    let accumulated = "";
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream") && res.body) {
      for await (const frame of parseSseStream(res.body, combinedSignal)) {
        if (!frame.data || frame.data === "[DONE]") continue;
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(frame.data) as Record<string, unknown>;
        } catch {
          const delta = redact(frame.data);
          accumulated += delta;
          yield makeEvent("text.delta", { delta });
          continue;
        }
        const evName = String(data.event ?? frame.event ?? "");
        if (preset === "dify" && typeof data.conversation_id === "string") {
          ctx.setExternalRef?.({
            kind: "rest",
            remoteTaskId: String(data.task_id ?? createId("dify")),
            endpoint: baseUrl,
            contextId: data.conversation_id,
          });
        }
        if (evName === "RunError" || evName === "error") {
          throw new Error(String(data.content ?? data.message ?? "Remote REST agent error"));
        }
        if (evName === "ToolCallStarted" && data.tool && typeof data.tool === "object") {
          const t = data.tool as Record<string, unknown>;
          yield makeEvent(
            "tool.call",
            {
              toolCallId: String(t.tool_call_id ?? createId("tc")),
              toolName: String(t.tool_name ?? "tool"),
              args: t.tool_args ?? {},
            },
            data,
          );
          continue;
        }
        if (evName === "ToolCallCompleted" && data.tool && typeof data.tool === "object") {
          const t = data.tool as Record<string, unknown>;
          yield makeEvent(
            "tool.result",
            {
              toolCallId: String(t.tool_call_id ?? createId("tc")),
              toolName: String(t.tool_name ?? "tool"),
              result: typeof t.result === "string" ? redact(t.result) : t.result,
              isError: Boolean(t.tool_call_error),
            },
            data,
          );
          continue;
        }
        // Extract streaming text delta across Agno (RunContent), Dify (answer), and generic shapes.
        const chunk =
          evName === "RunContent" || evName === "message" || evName === "agent_message" || !evName
            ? (data.content ?? data.answer ?? data.delta ?? data.text)
            : undefined;
        if (typeof chunk === "string" && chunk.length > 0) {
          const delta = redact(chunk);
          accumulated += delta;
          yield makeEvent("text.delta", { delta }, data);
        }
      }
    } else {
      const text = await res.text();
      try {
        const json = JSON.parse(text) as Record<string, unknown>;
        accumulated = redact(
          String(json.content ?? json.answer ?? json.message ?? json.text ?? text),
        );
      } catch {
        accumulated = redact(text);
      }
      if (accumulated) yield makeEvent("text.delta", { delta: accumulated });
    }

    if (accumulated) {
      yield makeEvent("text.message", { role: "assistant", text: accumulated });
    }
    yield makeEvent("run.finished", {
      status: "completed",
      ...(accumulated ? { summary: accumulated.slice(0, 400) } : {}),
    });
  }

  async cancel(_runId: string, _ref?: ExternalRunRef | null): Promise<void> {
    // REST streaming requests cancel immediately via AbortSignal.
  }
}
