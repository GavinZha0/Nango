// Native AG-UI HTTP+SSE Executor (zero CopilotKit/RxJS dependencies).
import {
  NangoError,
  createId,
  parseExternalAgentKey,
  type CanonicalEvent,
  type Executor,
  type ExternalEndpointConfig,
  type ExternalRunRef,
  type RunContext,
} from "@nango/shared";
import { parseSseStream } from "../shared/sse.js";
import { assertSafeOutboundUrl, createSafeFetch } from "@nango/kernel";
import { resolveTemplateUrl } from "../shared/url.js";

export interface AguiExecutorDeps {
  getEndpoint: (endpointId: string) => ExternalEndpointConfig | undefined;
  resolveHeaders: (
    credentialRef: string | undefined,
    userId?: string,
  ) => Promise<Record<string, string>>;
  getSessionMessages?: (sessionId: string) => Array<{ role: string; content: string }>;
  redact?: (text: string) => string;
  fetchImpl?: typeof fetch;
}

interface AguiEvent {
  type?: string;
  delta?: string;
  content?: string;
  message?: string;
  toolCallId?: string;
  toolCallName?: string;
  toolName?: string;
  result?: unknown;
}

export class AguiExecutor implements Executor {
  readonly kind = "agui";
  private readonly deps: AguiExecutorDeps;

  constructor(deps: AguiExecutorDeps) {
    this.deps = deps;
  }

  async *start(ctx: RunContext, signal: AbortSignal): AsyncIterable<CanonicalEvent> {
    const parsedKey = parseExternalAgentKey(ctx.agentId);
    if (!parsedKey) {
      throw new NangoError("INVALID_STATE", `Invalid AG-UI agent key: '${ctx.agentId}'`);
    }
    const endpointCfg = this.deps.getEndpoint(parsedKey.endpointId);
    if (!endpointCfg || !endpointCfg.enabled) {
      throw new NangoError("NOT_FOUND", `External endpoint '${parsedKey.endpointId}' unavailable`);
    }

    const activeUrl = resolveTemplateUrl(endpointCfg.urlTemplate ?? "", parsedKey.agentId);
    assertSafeOutboundUrl(activeUrl);

    const fetchImpl = createSafeFetch(
      this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : undefined,
    );
    const authHeaders = await this.deps.resolveHeaders(endpointCfg.credentialRef, ctx.userId);
    const redact = this.deps.redact ?? ((s: string) => s);

    const history = endpointCfg.sendFullHistory
      ? (this.deps.getSessionMessages?.(ctx.sessionId) ?? [])
      : [];
    const messages = [
      ...history.map((m, idx) => ({
        id: `hist_${idx}`,
        role: m.role,
        content: m.content,
      })),
    ];
    const lastMsg = messages[messages.length - 1];
    if (!lastMsg || lastMsg.role !== "user" || lastMsg.content !== ctx.task.goal) {
      messages.push({ id: createId("msg"), role: "user", content: ctx.task.goal });
    }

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

    const res = await fetchImpl(activeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...authHeaders,
      },
      body: JSON.stringify({
        threadId: ctx.sessionId,
        runId: ctx.run.id,
        messages,
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      }),
      signal: combinedSignal,
    });

    if (!res.ok || !res.body) {
      const errText = (await res.text().catch(() => "")).slice(0, 500);
      throw new Error(`AG-UI request failed (${res.status}): ${errText || res.statusText}`);
    }

    let accumulated = "";
    let reasoningText = "";
    const toolArgs = new Map<string, { name: string; rawArgs: string }>();

    for await (const frame of parseSseStream(res.body, combinedSignal)) {
      if (!frame.data || frame.data === "[DONE]") continue;
      let ev: AguiEvent;
      try {
        ev = JSON.parse(frame.data) as AguiEvent;
      } catch {
        continue;
      }
      const type = ev.type ?? "";
      if (type === "TEXT_MESSAGE_CONTENT" && typeof ev.delta === "string") {
        const delta = redact(ev.delta);
        accumulated += delta;
        yield makeEvent("text.delta", { delta }, ev);
      } else if (
        (type === "THINKING_TEXT_MESSAGE_CONTENT" || type === "REASONING_MESSAGE_CONTENT") &&
        typeof ev.delta === "string"
      ) {
        const delta = redact(ev.delta);
        reasoningText += delta;
        yield makeEvent("reasoning.delta", { delta }, ev);
      } else if (type === "TOOL_CALL_START" && ev.toolCallId) {
        toolArgs.set(ev.toolCallId, {
          name: ev.toolCallName ?? ev.toolName ?? "tool",
          rawArgs: "",
        });
      } else if (type === "TOOL_CALL_ARGS" && ev.toolCallId && typeof ev.delta === "string") {
        const entry = toolArgs.get(ev.toolCallId);
        if (entry) entry.rawArgs += ev.delta;
      } else if (type === "TOOL_CALL_END" && ev.toolCallId) {
        const entry = toolArgs.get(ev.toolCallId);
        let parsedArgs: unknown = entry?.rawArgs ?? {};
        if (entry?.rawArgs) {
          try {
            parsedArgs = JSON.parse(entry.rawArgs);
          } catch {
            parsedArgs = { raw: entry.rawArgs };
          }
        }
        yield makeEvent(
          "tool.call",
          {
            toolCallId: ev.toolCallId,
            toolName: entry?.name ?? ev.toolCallName ?? "tool",
            args: parsedArgs,
          },
          ev,
        );
      } else if (type === "TOOL_CALL_RESULT" && ev.toolCallId) {
        const entry = toolArgs.get(ev.toolCallId);
        const content = ev.content ?? ev.result ?? "";
        yield makeEvent(
          "tool.result",
          {
            toolCallId: ev.toolCallId,
            toolName: entry?.name ?? ev.toolCallName ?? "tool",
            ok: true,
            result: typeof content === "string" ? redact(content) : content,
          },
          ev,
        );
      } else if (type === "RUN_ERROR") {
        throw new Error(ev.message ?? "AG-UI run error");
      }
    }

    if (reasoningText) {
      yield makeEvent("reasoning.message", { text: reasoningText });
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
    // AG-UI cancels immediately via AbortSignal on the upstream fetch stream.
  }
}
