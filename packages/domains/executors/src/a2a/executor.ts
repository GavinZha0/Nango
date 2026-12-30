// A2A v1.0+ JSON-RPC 2.0 Executor (streaming SSE + non-streaming + HITL resume + CancelTask).
import {
  NangoError,
  createId,
  parseExternalAgentKey,
  type CanonicalEvent,
  type ChoiceOption,
  type DiscoveredExternalAgent,
  type Executor,
  type ExternalEndpointConfig,
  type ExternalRunRef,
  type RunContext,
} from "@nango/shared";
import { parseSseStream } from "../shared/sse.js";
import { assertSafeOutboundUrl, assertSafeResponseUrl, createSafeFetch } from "@nango/kernel";
import { resolveTemplateUrl } from "../shared/url.js";

export interface A2aExecutorDeps {
  getEndpoint: (endpointId: string) => ExternalEndpointConfig | undefined;
  getDiscoveredAgent: (key: string) => DiscoveredExternalAgent | undefined;
  resolveHeaders: (
    credentialRef: string | undefined,
    userId?: string,
  ) => Promise<Record<string, string>>;
  getLastExternalRef?: (taskId: string) => ExternalRunRef | null;
  getLastSessionExternalRef?: (sessionId: string, agentId: string) => ExternalRunRef | null;
  redact?: (text: string) => string;
  fetchImpl?: typeof fetch;
}

export interface A2aPollResult {
  state: "running" | "input_required" | "auth_required" | "completed" | "failed";
  text?: string;
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
  raw?: unknown;
}

function normalizeChoiceOption(raw: unknown): ChoiceOption | null {
  if (typeof raw === "string" && raw.trim()) {
    return { label: raw.trim() };
  }
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const label =
      typeof o.label === "string" && o.label.trim()
        ? o.label.trim()
        : typeof o.title === "string" && o.title.trim()
          ? o.title.trim()
          : typeof o.value === "string" && o.value.trim()
            ? o.value.trim()
            : "";
    if (!label) return null;
    const value = typeof o.value === "string" && o.value.trim() ? o.value.trim() : undefined;
    const description =
      typeof o.description === "string" && o.description.trim() ? o.description.trim() : undefined;
    return {
      label,
      ...(value && value !== label ? { value } : {}),
      ...(description ? { description } : {}),
    };
  }
  return null;
}

function extractA2aChoiceOptions(raw: unknown): ChoiceOption[] {
  if (!raw || typeof raw !== "object") return [];
  const r = raw as {
    metadata?: { options?: unknown };
    status?: { message?: { metadata?: { options?: unknown }; parts?: unknown[] } };
    parts?: unknown[];
    artifacts?: Array<{ parts?: unknown[] }>;
    artifact?: { parts?: unknown[] };
  };
  const candidates: unknown[] = [];
  if (Array.isArray(r.metadata?.options)) candidates.push(...r.metadata.options);
  if (Array.isArray(r.status?.message?.metadata?.options)) {
    candidates.push(...r.status.message.metadata.options);
  }
  const allParts = [
    ...(r.status?.message?.parts ?? []),
    ...(r.parts ?? []),
    ...(r.artifact?.parts ?? []),
    ...(r.artifacts?.flatMap((a) => a.parts ?? []) ?? []),
  ];
  for (const part of allParts) {
    if (!part || typeof part !== "object") continue;
    const p = part as { kind?: unknown; type?: unknown; data?: { options?: unknown } };
    if ((p.kind === "data" || p.type === "data") && Array.isArray(p.data?.options)) {
      candidates.push(...p.data.options);
    }
  }
  const out: ChoiceOption[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const opt = normalizeChoiceOption(c);
    if (opt && !seen.has(opt.label)) {
      seen.add(opt.label);
      out.push(opt);
    }
  }
  return out;
}

interface A2aPart {
  kind?: string;
  type?: string;
  text?: string;
  data?: unknown;
  file?: {
    name?: string;
    mimeType?: string;
    uri?: string;
    bytes?: string;
  };
}

interface A2aMessage {
  role?: string;
  parts?: A2aPart[];
  messageId?: string;
}

interface A2aTaskStatus {
  state?: string;
  message?: A2aMessage;
}

interface A2aResultEnvelope {
  id?: string;
  taskId?: string;
  contextId?: string;
  kind?: string;
  append?: boolean;
  lastChunk?: boolean;
  status?: A2aTaskStatus;
  artifact?: {
    artifactId?: string;
    name?: string;
    metadata?: Record<string, unknown>;
    parts?: A2aPart[];
  };
  artifacts?: Array<{ parts?: A2aPart[] }>;
  parts?: A2aPart[];
  metadata?: {
    metrics?: {
      input_tokens?: number;
      output_tokens?: number;
      total_tokens?: number;
    };
  };
  final?: boolean;
}

function extractA2aPromptText(raw: unknown, fallback: string): string {
  if (!raw || typeof raw !== "object") return fallback;
  const r = raw as A2aResultEnvelope;
  const parts = firstNonEmptyParts(
    r.status?.message?.parts,
    r.parts,
    r.artifact?.parts,
    r.artifacts?.flatMap((a) => a.parts ?? []),
  );
  const textOnly = parts
    .filter((p) => typeof p?.text === "string" && p.text.trim().length > 0)
    .map((p) => p.text!.trim())
    .join("\n")
    .trim();
  return textOnly || fallback;
}

function firstNonEmptyParts(...sources: Array<readonly A2aPart[] | undefined>): A2aPart[] {
  for (const src of sources) {
    if (Array.isArray(src) && src.length > 0) return src as A2aPart[];
  }
  return [];
}

function extractPartsText(parts: readonly A2aPart[] | undefined): string {
  if (!Array.isArray(parts)) return "";
  const chunks: string[] = [];
  for (const part of parts) {
    if (typeof part?.text === "string" && part.text.length > 0) {
      chunks.push(part.text);
    } else if (part?.file) {
      const label = part.file.name || part.file.mimeType || "attachment";
      if (part.file.uri) {
        chunks.push(`[${label}](${part.file.uri})`);
      } else if (part.file.bytes) {
        const mime = part.file.mimeType ? ` (${part.file.mimeType})` : "";
        chunks.push(`[Attachment: ${label}${mime}]`);
      }
    } else if (part?.data !== undefined) {
      chunks.push(typeof part.data === "string" ? part.data : JSON.stringify(part.data));
    }
  }
  return chunks.join("");
}

function extractWakePollResult(ctx: RunContext): A2aPollResult | null {
  if (ctx.wakeEvent?.eventType !== "a2a.task.updated") return null;
  const payload = ctx.wakeEvent.payload as { data?: unknown } | null;
  const data = payload?.data as Partial<A2aPollResult> | undefined;
  if (!data || typeof data.state !== "string" || data.state === "running") return null;
  return data as A2aPollResult;
}

function normalizeTaskState(raw?: string): string {
  if (!raw) return "";
  return raw
    .toLowerCase()
    .replace(/^task_state_/, "")
    .replaceAll("_", "-");
}

function extractResumeText(ctx: RunContext): string | null {
  const last = ctx.resumeInteractions[ctx.resumeInteractions.length - 1];
  if (!last) return null;
  const d = last.decision as { answer?: unknown; feedback?: unknown; approved?: unknown } | null;
  if (typeof d?.answer === "string" && d.answer.trim()) return d.answer.trim();
  if (typeof d?.feedback === "string" && d.feedback.trim()) return d.feedback.trim();
  if (d?.approved === false) return "Cancelled by user.";
  if (d?.approved === true) return "Approved.";
  return JSON.stringify(last.decision ?? "");
}

export class A2aExecutor implements Executor {
  readonly kind = "a2a";
  private readonly deps: A2aExecutorDeps;

  constructor(deps: A2aExecutorDeps) {
    this.deps = deps;
  }

  async *start(ctx: RunContext, signal: AbortSignal): AsyncIterable<CanonicalEvent> {
    const parsedKey = parseExternalAgentKey(ctx.agentId);
    if (!parsedKey) {
      throw new NangoError("INVALID_STATE", `Invalid A2A agent key: '${ctx.agentId}'`);
    }
    const endpointCfg = this.deps.getEndpoint(parsedKey.endpointId);
    if (!endpointCfg || !endpointCfg.enabled) {
      throw new NangoError("NOT_FOUND", `External endpoint '${parsedKey.endpointId}' unavailable`);
    }
    const discovered = this.deps.getDiscoveredAgent(ctx.agentId);
    const activeUrl =
      discovered?.endpoint ?? resolveTemplateUrl(endpointCfg.urlTemplate ?? "", parsedKey.agentId);
    assertSafeOutboundUrl(activeUrl);

    const fetchImpl = createSafeFetch(
      this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl, skipDnsCheck: true } : undefined,
    );
    const authHeaders = await this.deps.resolveHeaders(endpointCfg.credentialRef, ctx.userId);
    const redact = this.deps.redact ?? ((s: string) => s);

    const prevTaskRef = this.deps.getLastExternalRef?.(ctx.task.id) ?? null;
    const prevSessionRef =
      ctx.task.parentTaskId === null
        ? (this.deps.getLastSessionExternalRef?.(ctx.sessionId, ctx.agentId) ?? null)
        : null;
    const resumeText = extractResumeText(ctx);
    const messageText = resumeText ?? ctx.task.goal;
    // Direct 1:1 chat keeps session affinity; delegated subtasks run isolated.
    const contextId =
      prevTaskRef?.contextId ??
      prevSessionRef?.contextId ??
      (ctx.task.parentTaskId === null ? ctx.sessionId : undefined);
    const remoteTaskId = resumeText ? prevTaskRef?.remoteTaskId : undefined;

    const streaming = discovered ? discovered.capabilities.streaming : true;
    const method = streaming ? "message/stream" : "message/send";
    const messagePayload: Record<string, unknown> = {
      kind: "message",
      messageId: createId("msg"),
      role: "user",
      parts: [{ kind: "text", text: messageText }],
      ...(contextId ? { contextId } : {}),
      ...(remoteTaskId ? { taskId: remoteTaskId } : {}),
    };

    const rpcBody = {
      jsonrpc: "2.0",
      id: createId("rpc"),
      method,
      params: { message: messagePayload },
    };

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

    // Woken from sleeping/crash recovery: reuse poller payload when available, else inspect via tasks/get.
    if (ctx.resumeFromSleep && prevTaskRef?.remoteTaskId && !resumeText) {
      const polled =
        extractWakePollResult(ctx) ?? (await this.pollTask(prevTaskRef, combinedSignal));
      if (polled.state === "running") {
        // Separate wait expiry from overall job deadline — re-sleep before deadline; cancel only per policy.
        const rawDeadline =
          typeof prevTaskRef.meta?.deadlineAt === "string" ? prevTaskRef.meta.deadlineAt : null;
        const deadlineMs = rawDeadline ? Date.parse(rawDeadline) : NaN;
        const nowMs = Date.now();
        if (Number.isFinite(deadlineMs) && nowMs < deadlineMs) {
          const waitWindowMs = Math.max(
            1000,
            Math.min(
              deadlineMs - nowMs,
              ((prevTaskRef.meta?.waitWindowSec as number | undefined) ?? 300) * 1000,
            ),
          );
          await ctx.primitives.waitFor({
            eventTypes: ["a2a.task.updated"],
            meta: { kind: "a2a", remoteTaskId: prevTaskRef.remoteTaskId },
            timeoutAt: new Date(nowMs + waitWindowMs).toISOString(),
          });
          return;
        }
        const cancelOnDeadline = prevTaskRef.meta?.cancelOnDeadline !== false;
        if (cancelOnDeadline) {
          await this.cancel(ctx.run.id, prevTaskRef);
        }
        throw new Error("Remote A2A task exceeded job deadline while still working");
      }
      if (polled.state === "input_required" || polled.state === "auth_required") {
        const prompt = polled.text || "The remote agent requested additional input to continue.";
        const options =
          polled.state === "input_required" ? extractA2aChoiceOptions(polled.raw) : [];
        const isChoice = options.length > 0;
        const choiceQuestion = isChoice ? redact(extractA2aPromptText(polled.raw, prompt)) : prompt;
        await ctx.primitives.ask({
          kind: isChoice ? "choice" : "question",
          title:
            polled.state === "auth_required" ? "Authentication required" : "Agent requests input",
          payload: isChoice
            ? {
                remoteTaskId: prevTaskRef.remoteTaskId,
                state: "input-required",
                question: choiceQuestion,
                options,
                allowOther: true,
              }
            : {
                remoteTaskId: prevTaskRef.remoteTaskId,
                state: polled.state === "auth_required" ? "auth-required" : "input-required",
                prompt,
              },
        });
        yield makeEvent("run.finished", {
          status: "waiting",
          ...(polled.usage ? { usage: polled.usage } : {}),
        });
        return;
      }
      if (polled.state === "failed") {
        throw new Error(polled.text || "Remote A2A task failed");
      }
      if (polled.text) {
        yield makeEvent("text.delta", { delta: polled.text }, polled.raw);
        yield makeEvent("text.message", { role: "assistant", text: polled.text });
      }
      yield makeEvent("run.finished", {
        status: "completed",
        ...(polled.text ? { summary: polled.text.slice(0, 400) } : {}),
        ...(polled.usage ? { usage: polled.usage } : {}),
      });
      return;
    }

    const res = await fetchImpl(activeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: streaming ? "text/event-stream, application/json" : "application/json",
        ...authHeaders,
      },
      body: JSON.stringify(rpcBody),
      signal: combinedSignal,
    });
    assertSafeResponseUrl(res);

    if (!res.ok) {
      const errText = (await res.text().catch(() => "")).slice(0, 500);
      throw new Error(`A2A request failed (${res.status}): ${errText || res.statusText}`);
    }

    let accumulated = "";
    let reasoningText = "";
    let usage: { inputTokens: number; outputTokens: number; totalTokens: number } | undefined;
    let trackedTaskId: string | undefined = remoteTaskId;
    let trackedContextId: string | undefined = contextId;
    let awaitingInput = false;
    let lastRemoteState = "";

    const processResult = async (result: A2aResultEnvelope): Promise<CanonicalEvent[]> => {
      const emitted: CanonicalEvent[] = [];
      const tid =
        result.taskId ?? (result.kind === "task" || result.status ? result.id : undefined);
      if (tid && tid !== trackedTaskId) {
        trackedTaskId = tid;
        trackedContextId = result.contextId ?? trackedContextId;
        ctx.setExternalRef?.({
          kind: "a2a",
          remoteTaskId: trackedTaskId,
          endpoint: activeUrl,
          pollEventType: "a2a.task.updated",
          ...(trackedContextId ? { contextId: trackedContextId } : {}),
          meta: { endpointId: parsedKey.endpointId, userId: ctx.userId },
        });
      }

      const m = result.metadata?.metrics;
      if (m && typeof m.total_tokens === "number" && m.total_tokens > 0) {
        usage = {
          inputTokens: Math.round(m.input_tokens ?? 0),
          outputTokens: Math.round(m.output_tokens ?? 0),
          totalTokens: Math.round(m.total_tokens),
        };
      }

      // Direct message or artifact or status text chunks
      const directParts = firstNonEmptyParts(
        result.artifact?.parts,
        result.parts,
        result.artifacts?.flatMap((a) => a.parts ?? []),
        result.status?.message?.parts,
      );
      const text = redact(extractPartsText(directParts));

      const state = normalizeTaskState(result.status?.state);
      if (state) lastRemoteState = state;
      if (state === "input-required" || state === "auth-required") {
        awaitingInput = true;
        const prompt = text || "The remote agent requested additional input to continue.";
        const options = state === "input-required" ? extractA2aChoiceOptions(result) : [];
        const isChoice = options.length > 0;
        const choiceQuestion = isChoice ? redact(extractA2aPromptText(result, prompt)) : prompt;
        await ctx.primitives.ask({
          kind: isChoice ? "choice" : "question",
          title: state === "auth-required" ? "Authentication required" : "Agent requests input",
          payload: isChoice
            ? {
                remoteTaskId: trackedTaskId,
                state,
                question: choiceQuestion,
                options,
                allowOther: true,
              }
            : {
                remoteTaskId: trackedTaskId,
                state,
                prompt,
              },
        });
        return emitted;
      }

      if (state === "failed" || state === "rejected") {
        throw new Error(text || `Remote A2A task ${state}`);
      }

      if (text) {
        const isReasoning =
          result.artifact?.name === "reasoning" ||
          result.artifact?.metadata?.agno_content_category === "reasoning";
        if (isReasoning) {
          if (result.kind === "artifact-update" && result.append === false) {
            if (text === reasoningText) return emitted;
            const delta = text.startsWith(reasoningText) ? text.slice(reasoningText.length) : text;
            reasoningText = text;
            if (delta) emitted.push(makeEvent("reasoning.delta", { delta }, result));
          } else {
            reasoningText += text;
            emitted.push(makeEvent("reasoning.delta", { delta: text }, result));
          }
          return emitted;
        }

        // Per A2A spec, artifact-update append=true is an incremental delta; append=false or snapshots replace/extend.
        if (result.kind === "artifact-update" && result.append === true) {
          accumulated += text;
          emitted.push(makeEvent("text.delta", { delta: text }, result));
        } else if (result.kind === "artifact-update" && result.append === false) {
          if (text === accumulated) return emitted;
          const delta = text.startsWith(accumulated) ? text.slice(accumulated.length) : text;
          accumulated = text;
          if (delta) emitted.push(makeEvent("text.delta", { delta }, result));
        } else {
          const delta = text.startsWith(accumulated) ? text.slice(accumulated.length) : text;
          if (delta) {
            accumulated += delta;
            emitted.push(makeEvent("text.delta", { delta }, result));
          }
        }
      }
      return emitted;
    };

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream") && res.body) {
      for await (const frame of parseSseStream(res.body, combinedSignal)) {
        if (!frame.data || frame.data === "[DONE]") continue;
        let parsed: { result?: A2aResultEnvelope; error?: { message?: string } };
        try {
          parsed = JSON.parse(frame.data) as typeof parsed;
        } catch {
          continue;
        }
        if (parsed.error) {
          throw new Error(parsed.error.message ?? "A2A stream error");
        }
        if (parsed.result) {
          for (const ev of await processResult(parsed.result)) {
            yield ev;
          }
        }
      }
    } else {
      const json = (await res.json()) as {
        result?: A2aResultEnvelope;
        error?: { message?: string };
      };
      if (json.error) {
        throw new Error(json.error.message ?? "A2A RPC error");
      }
      if (json.result) {
        for (const ev of await processResult(json.result)) {
          yield ev;
        }
      }
    }

    if (reasoningText) {
      yield makeEvent("reasoning.message", { text: reasoningText });
    }

    // Remote task still running after response/stream closed: sleep and hand off to AsyncJobPoller.
    if (
      !awaitingInput &&
      trackedTaskId &&
      (lastRemoteState === "working" || lastRemoteState === "submitted")
    ) {
      const jobDeadlineSec = Math.max(
        endpointCfg.asyncTimeoutSec ?? 1800,
        endpointCfg.syncTimeoutSec,
      );
      const waitWindowSec = Math.min(jobDeadlineSec, 300);
      const nowMs = Date.now();
      const deadlineAt = new Date(nowMs + jobDeadlineSec * 1000).toISOString();
      const waitExpiryAt = new Date(nowMs + waitWindowSec * 1000).toISOString();
      ctx.setExternalRef?.({
        kind: "a2a",
        remoteTaskId: trackedTaskId,
        endpoint: activeUrl,
        pollEventType: "a2a.task.updated",
        ...(trackedContextId ? { contextId: trackedContextId } : {}),
        meta: {
          endpointId: parsedKey.endpointId,
          userId: ctx.userId,
          deadlineAt,
          waitWindowSec,
          cancelOnDeadline: true,
        },
      });
      await ctx.primitives.waitFor({
        eventTypes: ["a2a.task.updated"],
        meta: { kind: "a2a", remoteTaskId: trackedTaskId },
        timeoutAt: waitExpiryAt,
      });
      return;
    }

    if (accumulated) {
      yield makeEvent("text.message", { role: "assistant", text: accumulated });
    }
    yield makeEvent("run.finished", {
      status: awaitingInput ? "waiting" : "completed",
      ...(accumulated ? { summary: accumulated.slice(0, 400) } : {}),
      ...(usage ? { usage } : {}),
    });
  }

  async pollTask(ref: ExternalRunRef, signal?: AbortSignal): Promise<A2aPollResult> {
    assertSafeOutboundUrl(ref.endpoint);
    const fetchImpl = createSafeFetch(
      this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl, skipDnsCheck: true } : undefined,
    );
    const redact = this.deps.redact ?? ((s: string) => s);
    const endpointId = typeof ref.meta?.endpointId === "string" ? ref.meta.endpointId : undefined;
    const userId = typeof ref.meta?.userId === "string" ? ref.meta.userId : undefined;
    const endpointCfg = endpointId ? this.deps.getEndpoint(endpointId) : undefined;
    const authHeaders = endpointCfg?.credentialRef
      ? await this.deps.resolveHeaders(endpointCfg.credentialRef, userId)
      : {};

    const res = await fetchImpl(ref.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...authHeaders },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: createId("poll"),
        method: "tasks/get",
        params: { id: ref.remoteTaskId },
      }),
      signal: signal ?? AbortSignal.timeout(15_000),
    });
    assertSafeResponseUrl(res);
    if (!res.ok) {
      throw new Error(`A2A tasks/get failed (${res.status})`);
    }
    const json = (await res.json()) as {
      result?: A2aResultEnvelope;
      error?: { message?: string };
    };
    if (json.error) {
      return { state: "failed", text: json.error.message ?? "A2A tasks/get error", raw: json };
    }
    const result = json.result ?? {};
    const state = normalizeTaskState(result.status?.state);
    const parts = firstNonEmptyParts(
      result.artifacts?.flatMap((a) => a.parts ?? []),
      result.artifact?.parts,
      result.status?.message?.parts,
      result.parts,
    );
    const text = redact(extractPartsText(parts));
    const m = result.metadata?.metrics;
    const usage =
      m && typeof m.total_tokens === "number" && m.total_tokens > 0
        ? {
            inputTokens: Math.round(m.input_tokens ?? 0),
            outputTokens: Math.round(m.output_tokens ?? 0),
            totalTokens: Math.round(m.total_tokens),
          }
        : undefined;

    if (state === "working" || state === "submitted" || !state) {
      return { state: "running", raw: result };
    }
    if (state === "input-required") {
      return { state: "input_required", text, usage, raw: result };
    }
    if (state === "auth-required") {
      return { state: "auth_required", text, usage, raw: result };
    }
    if (
      state === "failed" ||
      state === "rejected" ||
      state === "canceled" ||
      state === "cancelled"
    ) {
      return { state: "failed", text: text || `Remote A2A task ${state}`, usage, raw: result };
    }
    return { state: "completed", text, usage, raw: result };
  }

  async cancel(_runId: string, ref?: ExternalRunRef | null): Promise<void> {
    if (!ref?.remoteTaskId || !ref.endpoint) return;
    const fetchImpl = createSafeFetch(
      this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl, skipDnsCheck: true } : undefined,
    );
    try {
      assertSafeOutboundUrl(ref.endpoint);
      const endpointId = typeof ref.meta?.endpointId === "string" ? ref.meta.endpointId : undefined;
      const userId = typeof ref.meta?.userId === "string" ? ref.meta.userId : undefined;
      const endpointCfg = endpointId ? this.deps.getEndpoint(endpointId) : undefined;
      const authHeaders = endpointCfg?.credentialRef
        ? await this.deps.resolveHeaders(endpointCfg.credentialRef, userId)
        : {};
      await fetchImpl(ref.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: createId("cancel"),
          method: "tasks/cancel",
          params: { id: ref.remoteTaskId },
        }),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // Best-effort remote cancellation.
    }
  }
}
