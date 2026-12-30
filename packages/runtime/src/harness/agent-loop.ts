// Self-controlled AI SDK v7 loop with atomic checkpoints, durable steering, RW tool barrier, and HITL.
import { formatInboxAsData, type InboxManager, type KernelStore } from "@nango/kernel";
import type {
  CanonicalEvent,
  InboxRecord,
  MessageAttachment,
  RunContext,
  SecurityCheckpointId,
  TokenUsage,
  ToolRiskLevel,
} from "@nango/shared";
import {
  DEFAULT_MAX_STEPS,
  createId,
  isToolErrorOutcome,
  isToolOutcome,
  toToolModelOutput,
  toolError,
} from "@nango/shared";
import {
  isStepCount,
  streamText,
  type LanguageModel,
  type ModelMessage,
  type ToolApprovalConfiguration,
  type ToolSet,
} from "ai";
import { createStreamRedactor } from "../guardrails/stream-redactor.js";
import { formatLlmError } from "../llm/provider.js";
import { ToolInvoker, type InvokeContext } from "../tools/invoker.js";
import { compactMessages } from "./compaction.js";
import { composePrompt } from "./prompt-composer.js";
import { applyResumeInteractions } from "./resume.js";
import { buildUserMessageContent, reconstructTranscript } from "./transcript.js";

export interface AgentLoopConfig {
  store: KernelStore;
  inbox: InboxManager;
  model: LanguageModel;
  invoker?: ToolInvoker;
  system?: string;
  turnContext?: string;
  tools?: ToolSet;
  writeTools?: ReadonlySet<string>;
  toolRisks?: ReadonlyMap<string, ToolRiskLevel>;
  maxSteps?: number;
  maxConsecutiveToolErrors?: number;
  contextWindowTokens?: number;
  resolveCallToolMeta?: (
    toolName: string,
  ) => { isWrite?: boolean; riskLevel?: ToolRiskLevel } | undefined;
  sanitizeToolOutput?: (toolName: string, output: unknown) => unknown;
  redactText?: (text: string, meta?: { runId?: string; stepNo?: number }) => string;
  getRedactHoldBack?: () => number;
  initialMessages?: ModelMessage[];
  summarizeOnMaxSteps?: boolean;
}

export interface AgentLoopOutcome {
  status: "completed" | "waiting" | "sleeping" | "interrupted" | "failed";
  text: string;
  interactionId?: string;
  interactionIds?: string[];
  error?: string;
  errorDetail?: Record<string, unknown>;
  usage: TokenUsage;
}

// Read-concurrent, write-serialized barrier for tool calls within a single run.
class ToolExecutionBarrier {
  private activeReads = 0;
  private writePending = 0;
  private chain: Promise<void> = Promise.resolve();
  private readWaiters: Array<() => void> = [];

  async runRead<T>(fn: () => Promise<T>): Promise<T> {
    while (this.writePending > 0) {
      await this.chain;
    }
    this.activeReads++;
    try {
      return await fn();
    } finally {
      this.activeReads--;
      if (this.activeReads === 0) {
        const waiters = this.readWaiters.splice(0);
        for (const w of waiters) w();
      }
    }
  }

  async runWrite<T>(fn: () => Promise<T>): Promise<T> {
    this.writePending++;
    const prev = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((r) => {
      release = r;
    });
    try {
      await prev;
      while (this.activeReads > 0) {
        await new Promise<void>((r) => this.readWaiters.push(r));
      }
      return await fn();
    } finally {
      this.writePending--;
      release();
    }
  }
}

// Place dynamic per-turn context right before the trailing user message on normal turns, or at
// the end on resumed turns (after tool results), so system + all earlier turns stay cache-stable.
function injectTurnContext(messages: ModelMessage[], turnContext: string): ModelMessage[] {
  const ctxMsg: ModelMessage = { role: "user", content: turnContext };
  const last = messages[messages.length - 1];
  if (last?.role === "user") {
    return [...messages.slice(0, -1), ctxMsg, last];
  }
  return [...messages, ctxMsg];
}

function isToolOutputError(output: unknown): boolean {
  return isToolErrorOutcome(output);
}

function sanitizeResponseMessages(
  rawMessages: readonly ModelMessage[],
  pendingToolCallIds: ReadonlySet<string>,
  redact: (text: string) => string,
): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (const m of rawMessages) {
    if (m.role === "assistant") {
      if (typeof m.content === "string") {
        out.push({ ...m, content: redact(m.content) });
      } else if (Array.isArray(m.content)) {
        const parts = m.content
          .filter((part) => {
            if (!part || typeof part !== "object" || !("type" in part)) return true;
            // Transient SDK approval-request parts are not replayable history once resolved.
            return part.type !== "tool-approval-request";
          })
          .map((part) => {
            if (part && typeof part === "object" && "type" in part) {
              if (part.type === "text" && "text" in part && typeof part.text === "string") {
                return { ...part, text: redact(part.text) };
              }
              if (part.type === "reasoning" && "text" in part && typeof part.text === "string") {
                return { ...part, text: redact(part.text) };
              }
            }
            return part;
          });
        if (parts.length > 0) {
          out.push({ ...m, content: parts as typeof m.content });
        }
      } else {
        out.push(m);
      }
    } else if (m.role === "tool" && Array.isArray(m.content)) {
      const parts = m.content.filter((part) => {
        if (!part || typeof part !== "object" || !("type" in part)) return true;
        if (part.type === "tool-result") {
          const id = (part as { toolCallId?: unknown }).toolCallId;
          // Omit placeholder tool-results for calls that suspended via ask()/approval.
          if (typeof id === "string" && pendingToolCallIds.has(id)) return false;
        }
        return true;
      });
      if (parts.length > 0) {
        out.push({ ...m, content: parts as typeof m.content });
      }
    }
  }
  return out;
}

function isUntrustedExternalTool(toolName: string): boolean {
  return toolName === "call_tool" || toolName.includes("__") || toolName.startsWith("ext:");
}

function appendInboxMessages(
  target: ModelMessage[],
  store: KernelStore,
  runId: string,
  stepNo: number,
  items: InboxRecord[],
  eventIds?: Array<string | null>,
): boolean {
  if (items.length === 0) return false;
  const userSteering: string[] = [];
  const externalItems: InboxRecord[] = [];
  for (const item of items) {
    if (item.eventType === "steering.message") {
      const text = String((item.payload as { text?: string })?.text ?? "");
      if (text) userSteering.push(text);
    } else {
      externalItems.push(item);
    }
  }
  for (const text of userSteering) {
    target.push({ role: "user", content: text });
    const evt = store.appendRunEvent(runId, stepNo, "text.message", { role: "user", text });
    eventIds?.push(evt.id);
  }
  if (externalItems.length > 0) {
    const data = formatInboxAsData(externalItems);
    const evt = store.appendRunEvent(runId, stepNo, "inbox.injected", {
      inboxIds: externalItems.map((i) => i.id),
      count: externalItems.length,
      data,
    });
    const callId = createId("inbcall");
    target.push({
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: callId, toolName: "read_inbox", input: {} }],
    });
    target.push({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: callId,
          toolName: "read_inbox",
          output: { type: "json", value: data as never },
        },
      ],
    });
    eventIds?.push(evt.id, evt.id);
    return true;
  }
  return false;
}

export async function runAgentLoop(
  ctx: RunContext,
  cfg: AgentLoopConfig,
  signal: AbortSignal,
): Promise<AgentLoopOutcome> {
  const { store, inbox } = cfg;
  const maxSteps = cfg.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxConsecutiveToolErrors = cfg.maxConsecutiveToolErrors ?? 3;
  const reconstructed = cfg.initialMessages
    ? {
        messages: [...cfg.initialMessages],
        eventIds: cfg.initialMessages.map(() => null) as Array<string | null>,
        lastInputTokens: 0,
        lastMeasuredMessageCount: 0,
      }
    : reconstructTranscript(store, ctx);
  const messages = reconstructed.messages;
  const historyEventIds = reconstructed.eventIds;

  const currentTaskEvents = store.listTaskEvents(ctx.task.id);
  // SECURITY: Track whether this task has ingested untrusted external data (survives HITL resume via persisted events).
  let runTainted =
    currentTaskEvents.some(
      (e) =>
        e.eventType === "inbox.injected" ||
        (e.eventType === "tool.result" &&
          isUntrustedExternalTool(String((e.payload as { toolName?: unknown })?.toolName ?? ""))),
    ) ||
    (ctx.wakeEvent != null &&
      ctx.wakeEvent.source !== "steering" &&
      ctx.wakeEvent.source !== "followup" &&
      ctx.wakeEvent.source !== "interaction");
  const taskHasUserTurn = currentTaskEvents.some(
    (e) => e.eventType === "text.message" && (e.payload as { role?: string }).role === "user",
  );
  if (!cfg.initialMessages && !taskHasUserTurn) {
    const rawAttachments = (ctx.task.input as { attachments?: MessageAttachment[] } | null)
      ?.attachments;
    const attachments =
      Array.isArray(rawAttachments) && rawAttachments.length > 0 ? rawAttachments : undefined;
    messages.push({
      role: "user",
      content: buildUserMessageContent(store, ctx.task.goal, attachments),
    });
    const evt = store.appendRunEvent(ctx.run.id, 0, "text.message", {
      role: "user",
      text: ctx.task.goal,
      ...(attachments ? { attachments } : {}),
    });
    historyEventIds.push(evt.id);

    const ingressHits = (
      ctx.task.input as {
        ingressGuardHits?: Array<{
          ruleId: string;
          ruleName: string;
          action: string;
          count: number;
        }>;
      } | null
    )?.ingressGuardHits;
    if (Array.isArray(ingressHits)) {
      const safePreview = ctx.task.goal.slice(0, 120);
      for (const hit of ingressHits) {
        store.appendRunEvent(ctx.run.id, 0, "guardrail.hit", {
          nodeId: "ingress.sensitive",
          ruleId: hit.ruleId,
          action: hit.action,
          scope: "input",
          count: hit.count,
          preview: hit.action === "warn" ? `Matched ${hit.ruleName} (${hit.count}x)` : safePreview,
        });
      }
    }

    // SECURITY: Inject task-bound proactive inboxEvents as untrusted read_inbox tool data via
    // formatInboxAsData() — never concatenated into the user goal.
    const rawInboxEvents = (ctx.task.input as { inboxEvents?: unknown } | null)?.inboxEvents;
    if (Array.isArray(rawInboxEvents) && rawInboxEvents.length > 0) {
      if (
        appendInboxMessages(
          messages,
          store,
          ctx.run.id,
          0,
          rawInboxEvents as InboxRecord[],
          historyEventIds,
        )
      ) {
        runTainted = true;
      }
    }
  }

  const rawTools = cfg.tools ?? {};
  const sanitize = cfg.sanitizeToolOutput;
  const invoker =
    cfg.invoker ??
    new ToolInvoker({
      security: ctx.security,
      blobs: store.blobs,
      resolveCallToolMeta: cfg.resolveCallToolMeta,
      sanitizeOutput: sanitize ? (name, out) => sanitize(name, out) : undefined,
    });

  const baseInvokeCtx = (overrides?: Partial<InvokeContext>): InvokeContext => ({
    origin: ctx.unattended ? "automation" : "agent",
    userId: ctx.userId,
    agentId: ctx.agentId,
    sessionId: ctx.sessionId,
    taskId: ctx.task.id,
    runId: ctx.run.id,
    workingDir: ctx.workingDir,
    unattended: ctx.unattended,
    tainted: runTainted,
    approvalMode: ctx.task.approvalMode ?? undefined,
    approvalModeSource: ctx.task.approvalModeSource ?? undefined,
    suspendPolicy: "interaction",
    signal,
    ...overrides,
  });

  const emitPersisted = (
    type: CanonicalEvent["type"],
    stepNo: number,
    seq: number,
    payload: unknown,
    timestamp = new Date().toISOString(),
  ) => {
    ctx.emit({
      type,
      runId: ctx.run.id,
      taskId: ctx.task.id,
      sessionId: ctx.sessionId,
      userId: ctx.userId,
      stepNo,
      seq,
      timestamp,
      payload,
    } as CanonicalEvent);
  };

  // Resume from resolved HITL interactions (supports multi-tool approval in a single step).
  await applyResumeInteractions({
    ctx,
    store,
    invoker,
    rawTools,
    writeTools: cfg.writeTools,
    toolRisks: cfg.toolRisks,
    messages,
    eventIds: historyEventIds,
    baseInvokeCtx,
    emitPersisted,
  });

  // Zero always-on prompt tax: inject unread inbox items only when present.
  store.db.tx(() => {
    const items = inbox.drainUnreadForSession(ctx.sessionId);
    if (
      appendInboxMessages(messages, store, ctx.run.id, ctx.run.stepCursor, items, historyEventIds)
    ) {
      runTainted = true;
    }
  });

  let suspendedStatus: "waiting" | "sleeping" | null = null;
  const checkRunSuspended = (): "waiting" | "sleeping" | null => {
    if (suspendedStatus) return suspendedStatus;
    const status = store.getRun(ctx.run.id)?.status;
    if (status === "waiting" || status === "sleeping") {
      suspendedStatus = status;
      return status;
    }
    return null;
  };

  // CONTRACT: Persist tool.call before tool.execute runs; serialize write tools via ToolExecutionBarrier.
  const barrier = new ToolExecutionBarrier();
  const persistedToolCallIds = new Set<string>();
  const toolStartTimes = new Map<string, number>();
  const deniedToolCalls = new Map<string, string>();
  const approvalMetaByCallId = new Map<
    string,
    { nodeId: SecurityCheckpointId; guardId?: string }
  >();
  let stepCounter = ctx.run.stepCursor;
  let consecutiveToolErrors = 0;
  let lastStepHadToolCalls = false;
  let lastStepMessages: ModelMessage[] = messages;

  const tools: ToolSet = {};
  for (const [name, def] of Object.entries(rawTools)) {
    const t = def as { execute?: (input: unknown, opts: { toolCallId: string }) => unknown };
    if (typeof t.execute === "function") {
      const origExecute = t.execute;
      const isWrite = cfg.writeTools?.has(name) ?? false;
      const riskLevel = cfg.toolRisks?.get(name);
      tools[name] = {
        ...def,
        toModelOutput: ({ output }: { output: unknown }) => toToolModelOutput(output),
        execute: async (input: unknown, opts: { toolCallId: string }) => {
          if (checkRunSuspended()) {
            return toolError("CANCELLED", "Task already suspended");
          }
          const runTool = async () => {
            if (checkRunSuspended()) {
              return toolError("CANCELLED", "Task already suspended");
            }
            const outcome = await invoker.invoke(
              {
                toolCallId: opts?.toolCallId ?? createId("tc"),
                name,
                args: input,
                isWrite,
                riskLevel,
              },
              baseInvokeCtx(),
              async (args) => await origExecute(args, opts),
              {
                skipPolicyCheck: true,
                onBeforeExecute: () => {
                  if (opts?.toolCallId) {
                    toolStartTimes.set(opts.toolCallId, Date.now());
                    if (!persistedToolCallIds.has(opts.toolCallId)) {
                      const tcEvt = store.appendRunEvent(ctx.run.id, stepCounter + 1, "tool.call", {
                        toolCallId: opts.toolCallId,
                        toolName: name,
                        args: input,
                      });
                      persistedToolCallIds.add(opts.toolCallId);
                      emitPersisted(
                        "tool.call",
                        tcEvt.stepNo,
                        tcEvt.seq,
                        tcEvt.payload,
                        tcEvt.createdAt,
                      );
                    }
                  }
                },
              },
            );
            checkRunSuspended();
            if (outcome.kind === "result") {
              if (isUntrustedExternalTool(name)) runTainted = true;
              return outcome.output;
            }
            return toolError("POLICY_DENIED", outcome.reason);
          };
          let effectiveIsWrite = isWrite;
          if (name === "call_tool" && input && typeof input === "object") {
            const target = (input as { toolName?: unknown }).toolName;
            if (typeof target === "string" && target.length > 0) {
              effectiveIsWrite = cfg.resolveCallToolMeta?.(target)?.isWrite ?? false;
            }
          }
          return effectiveIsWrite ? barrier.runWrite(runTool) : barrier.runRead(runTool);
        },
      } as ToolSet[string];
    } else {
      tools[name] = def;
    }
  }

  const toolApproval: ToolApprovalConfiguration<ToolSet, unknown> = ({ toolCall }) => {
    if (checkRunSuspended()) {
      deniedToolCalls.set(toolCall.toolCallId, "Task already suspended");
      return { type: "denied", reason: "Task already suspended" };
    }
    const pre = invoker.preflight(
      {
        toolCallId: toolCall.toolCallId,
        name: toolCall.toolName,
        args: toolCall.input,
        isWrite: cfg.writeTools?.has(toolCall.toolName) ?? false,
        riskLevel: cfg.toolRisks?.get(toolCall.toolName),
      },
      baseInvokeCtx(),
    );
    const verdict = pre.decision;
    if (verdict.action === "deny") {
      deniedToolCalls.set(toolCall.toolCallId, verdict.reason);
      const deniedEvt = store.appendRunEvent(ctx.run.id, stepCounter + 1, "policy.denied", {
        toolCallId: toolCall.toolCallId,
        toolName: pre.effectiveName,
        reason: verdict.reason,
        nodeId: verdict.checkpoint ?? "pretool.approval",
        ...(verdict.guardId ? { guardId: verdict.guardId } : {}),
      });
      emitPersisted(
        "policy.denied",
        deniedEvt.stepNo,
        deniedEvt.seq,
        deniedEvt.payload,
        deniedEvt.createdAt,
      );
      return { type: "denied", reason: verdict.reason };
    }
    if (verdict.action === "require_approval") {
      approvalMetaByCallId.set(toolCall.toolCallId, {
        nodeId: verdict.checkpoint ?? "pretool.approval",
        ...(verdict.guardId ? { guardId: verdict.guardId } : {}),
      });
      return { type: "user-approval", reason: verdict.reason };
    }
    return "approved";
  };

  const sessionRec = store.getSession(ctx.sessionId);
  // Keep system prompt stable across turns for prompt caching; move dynamic wsCtx and
  // compactionSummary into turnContext injected in prepareStep.
  const composedPrompt = composePrompt({
    staticParts: [
      cfg.system,
      sessionRec?.handoffSummary ? `## Handoff Summary\n${sessionRec.handoffSummary}` : undefined,
    ],
    turnParts: [
      sessionRec?.compactionSummary
        ? `## Earlier Context Summary\n${sessionRec.compactionSummary}`
        : undefined,
      cfg.turnContext,
    ],
  });
  const effectiveSystem = composedPrompt.system ?? "";

  let finalText = "";
  let stepReasoningText = "";
  let stepReasoningStartMs: number | null = null;
  let stepReasoningEndMs: number | null = null;
  let lastStepInputTokens = reconstructed.lastInputTokens;
  let lastMeasuredMessageCount = reconstructed.lastMeasuredMessageCount;
  const pendingApprovals: Array<{
    toolCallId: string;
    toolName: string;
    args: unknown;
    reason?: string;
  }> = [];
  const totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  const result = streamText({
    model: cfg.model,
    system: effectiveSystem || undefined,
    messages,
    tools,
    toolApproval,
    abortSignal: signal,
    stopWhen: [
      isStepCount(maxSteps),
      () => checkRunSuspended() !== null,
      () => consecutiveToolErrors >= maxConsecutiveToolErrors,
    ],
    prepareStep: ({ messages: stepMsgs }) => {
      const next: ModelMessage[] = [...stepMsgs];
      while (historyEventIds.length < next.length) {
        historyEventIds.push(null);
      }
      store.db.tx(() => {
        const items = inbox.drainSteeringForSession(ctx.sessionId);
        if (appendInboxMessages(next, store, ctx.run.id, stepCounter, items, historyEventIds)) {
          runTainted = true;
        }
      });
      const {
        messages: compacted,
        compacted: didCompact,
        summary,
        compactedCount,
      } = compactMessages(next, {
        lastInputTokens: lastStepInputTokens,
        measuredMessageCount: lastMeasuredMessageCount,
        eventIds: historyEventIds,
        contextWindowTokens: cfg.contextWindowTokens,
      });
      if (didCompact && summary && compactedCount > 0) {
        let watermarkId: string | null = null;
        for (let i = Math.min(compactedCount, historyEventIds.length) - 1; i >= 0; i--) {
          if (historyEventIds[i]) {
            watermarkId = historyEventIds[i]!;
            break;
          }
        }
        historyEventIds.splice(0, compactedCount, null);
        store.updateSession(ctx.sessionId, {
          compactionSummary: summary,
          ...(watermarkId ? { compactedBeforeEventId: watermarkId } : {}),
        });
      }
      const shouldInjectTurnContext =
        Boolean(composedPrompt.turnContext) && stepCounter === ctx.run.stepCursor;
      const withTurnContext: ModelMessage[] = shouldInjectTurnContext
        ? injectTurnContext(compacted, composedPrompt.turnContext!)
        : compacted;
      if (shouldInjectTurnContext) {
        const insertIdx =
          compacted[compacted.length - 1]?.role === "user"
            ? compacted.length - 1
            : compacted.length;
        historyEventIds.splice(insertIdx, 0, null);
      }
      lastStepMessages = withTurnContext;
      lastMeasuredMessageCount = withTurnContext.length;
      return { messages: withTurnContext };
    },
    onStepEnd: (step) => {
      stepCounter += 1;
      lastStepHadToolCalls = step.toolCalls.length > 0;
      const events: Array<{ eventType: CanonicalEvent["type"]; payload: unknown }> = [];
      const redact = cfg.redactText ?? ((t: string) => t);
      if (stepReasoningText.trim()) {
        const endMs = stepReasoningEndMs ?? Date.now();
        const durationMs = stepReasoningStartMs
          ? Math.max(0, endMs - stepReasoningStartMs)
          : undefined;
        events.push({
          eventType: "reasoning.message",
          payload: {
            text: redact(stepReasoningText),
            ...(durationMs !== undefined ? { durationMs } : {}),
          },
        });
      }
      stepReasoningText = "";
      stepReasoningStartMs = null;
      stepReasoningEndMs = null;
      if (step.text) {
        const safeText = redact(step.text, { runId: ctx.run.id, stepNo: stepCounter });
        finalText = safeText;
        events.push({ eventType: "text.message", payload: { role: "assistant", text: safeText } });
      }
      for (const tc of step.toolCalls) {
        if (!persistedToolCallIds.has(tc.toolCallId)) {
          events.push({
            eventType: "tool.call",
            payload: { toolCallId: tc.toolCallId, toolName: tc.toolName, args: tc.input },
          });
          persistedToolCallIds.add(tc.toolCallId);
        }
      }
      const pendingInteractionCallIds = new Set<string>(
        store
          .listInteractions({ taskId: ctx.task.id, status: "pending" })
          .map((i) => i.toolCallId)
          .filter((id): id is string => Boolean(id)),
      );
      const resolvedToolCallIds = new Set<string>();
      let stepErrors = 0;
      let stepOutcomes = 0;
      for (const tr of step.toolResults) {
        resolvedToolCallIds.add(tr.toolCallId);
        // Suspended tool calls (e.g. ask()) emit their real tool.result on resume.
        if (pendingInteractionCallIds.has(tr.toolCallId)) continue;
        stepOutcomes++;
        const started = toolStartTimes.get(tr.toolCallId);
        const durationMs = started ? Date.now() - started : undefined;
        toolStartTimes.delete(tr.toolCallId);
        const isErr = isToolOutputError(tr.output);
        if (isErr) stepErrors++;
        const unwrappedResult = isToolOutcome(tr.output)
          ? tr.output.ok
            ? tr.output.data
            : tr.output.error
          : tr.output;
        events.push({
          eventType: "tool.result",
          payload: {
            toolCallId: tr.toolCallId,
            toolName: tr.toolName,
            ok: !isErr,
            result: unwrappedResult,
            ...(isErr ? { isError: true } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          },
        });
      }
      // CONTRACT: Policy-denied and SDK-errored tool calls never enter step.toolResults; emit
      // matching error tool.result events so the ledger stays balanced and UI cards do not spin.
      const toolErrorById = new Map<string, string>();
      for (const part of step.content) {
        if (part.type === "tool-error" && !resolvedToolCallIds.has(part.toolCallId)) {
          const msg = part.error instanceof Error ? part.error.message : String(part.error);
          toolErrorById.set(part.toolCallId, msg);
        }
      }
      for (const tc of step.toolCalls) {
        if (resolvedToolCallIds.has(tc.toolCallId)) continue;
        const deniedReason = deniedToolCalls.get(tc.toolCallId);
        if (deniedReason !== undefined) {
          deniedToolCalls.delete(tc.toolCallId);
          resolvedToolCallIds.add(tc.toolCallId);
          stepOutcomes++;
          stepErrors++;
          events.push({
            eventType: "tool.result",
            payload: {
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              ok: false,
              result: toolError("POLICY_DENIED", deniedReason).error,
              isError: true,
            },
          });
          continue;
        }
        const errMsg = toolErrorById.get(tc.toolCallId);
        if (errMsg !== undefined) {
          resolvedToolCallIds.add(tc.toolCallId);
          stepOutcomes++;
          stepErrors++;
          events.push({
            eventType: "tool.result",
            payload: {
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              ok: false,
              result: toolError("TOOL_ERROR", errMsg).error,
              isError: true,
            },
          });
        }
      }
      if (stepOutcomes > 0) {
        consecutiveToolErrors = stepErrors === stepOutcomes ? consecutiveToolErrors + 1 : 0;
      }

      const usage: TokenUsage = {
        inputTokens: step.usage.inputTokens ?? 0,
        outputTokens: step.usage.outputTokens ?? 0,
        totalTokens: (step.usage.inputTokens ?? 0) + (step.usage.outputTokens ?? 0),
      };
      lastStepInputTokens = usage.inputTokens;
      totalUsage.inputTokens += usage.inputTokens;
      totalUsage.outputTokens += usage.outputTokens;
      totalUsage.totalTokens += usage.totalTokens;

      // Persist authoritative AI SDK response.messages for faithful replay across restarts.
      const stepTranscript = sanitizeResponseMessages(
        step.response.messages as ModelMessage[],
        pendingInteractionCallIds,
        redact,
      );
      // CONTRACT: Persist step.messages before supplemental tool.result events (e.g. policy-denied)
      // so replay in rowid ASC order always emits assistant tool-calls before their tool-results.
      const stepEvents: Array<{
        eventType: CanonicalEvent["type"] | "step.messages";
        payload: unknown;
      }> =
        stepTranscript.length > 0
          ? [
              {
                eventType: "step.messages",
                payload: { messages: stepTranscript, inputTokens: usage.inputTokens },
              },
              ...events,
            ]
          : [...events];

      const committed = store.commitStepCheckpoint({
        runId: ctx.run.id,
        taskId: ctx.task.id,
        stepNo: stepCounter,
        events: stepEvents,
        usage,
      });
      const stepMsgEventId =
        committed.events.find((e) => e.eventType === "step.messages")?.id ?? null;
      for (let i = 0; i < step.response.messages.length; i++) {
        historyEventIds.push(stepMsgEventId);
      }
      for (const e of committed.events) {
        if (e.eventType === "step.messages") continue;
        emitPersisted(
          e.eventType as CanonicalEvent["type"],
          e.stepNo,
          e.seq,
          e.payload,
          e.createdAt,
        );
      }
    },
  });

  const redactStream = cfg.redactText ?? ((t: string) => t);
  const streamHoldBack = cfg.getRedactHoldBack?.() ?? 0;
  const textRedactor = createStreamRedactor({ redact: redactStream, holdBack: streamHoldBack });
  const reasoningRedactor = createStreamRedactor({
    redact: redactStream,
    holdBack: streamHoldBack,
  });
  const flushReasoning = () => {
    const tail = reasoningRedactor.flush();
    if (tail) emitPersisted("reasoning.delta", stepCounter, 0, { delta: tail });
  };
  const flushText = () => {
    const tail = textRedactor.flush();
    if (tail) emitPersisted("text.delta", stepCounter, 0, { delta: tail });
  };
  const flushStreams = () => {
    flushReasoning();
    flushText();
  };

  let streamError: unknown = null;
  for await (const part of result.fullStream) {
    if (part.type === "error") {
      flushStreams();
      streamError = part.error;
      break;
    } else if (part.type === "reasoning-delta") {
      if (stepReasoningStartMs === null) stepReasoningStartMs = Date.now();
      stepReasoningEndMs = null;
      stepReasoningText += part.text;
      const safeDelta = reasoningRedactor.push(part.text);
      if (safeDelta) emitPersisted("reasoning.delta", stepCounter, 0, { delta: safeDelta });
    } else if (part.type === "reasoning-end") {
      if (stepReasoningStartMs !== null && stepReasoningEndMs === null) {
        stepReasoningEndMs = Date.now();
      }
      flushReasoning();
    } else if (part.type === "text-delta") {
      if (stepReasoningStartMs !== null && stepReasoningEndMs === null) {
        stepReasoningEndMs = Date.now();
      }
      flushReasoning();
      const safeDelta = textRedactor.push(part.text);
      if (safeDelta) emitPersisted("text.delta", stepCounter, 0, { delta: safeDelta });
    } else if (
      part.type === "text-end" ||
      part.type === "tool-input-start" ||
      part.type === "tool-call" ||
      part.type === "finish-step" ||
      part.type === "finish"
    ) {
      flushStreams();
    } else if (part.type === "tool-approval-request" && !part.isAutomatic) {
      flushStreams();
      // QUIRK: AI SDK v7 also emits tool-approval-request with isAutomatic: true for auto-approved calls.
      pendingApprovals.push({
        toolCallId: part.toolCall.toolCallId,
        toolName: part.toolCall.toolName,
        args: part.toolCall.input,
        reason: part.reason,
      });
    }
  }
  flushStreams();

  if (signal.aborted) {
    return { status: "interrupted", text: finalText, usage: totalUsage };
  }

  if (streamError !== null) {
    const formatted = formatLlmError(streamError);
    const errorDetail: Record<string, unknown> = {
      code: formatted.code,
      title: formatted.title,
      ...(formatted.hint ? { hint: formatted.hint } : {}),
      ...(formatted.statusCode !== undefined ? { statusCode: formatted.statusCode } : {}),
      retryable: formatted.retryable,
      ...(formatted.details ? { details: formatted.details } : {}),
    };
    return {
      status: "failed",
      text: finalText,
      error: formatted.message,
      errorDetail,
      usage: totalUsage,
    };
  }

  const suspended = checkRunSuspended();
  if (suspended !== null) {
    return { status: suspended, text: finalText, usage: totalUsage };
  }

  if (pendingApprovals.length > 0) {
    const { interactions } = store.commitStepCheckpoint({
      runId: ctx.run.id,
      taskId: ctx.task.id,
      stepNo: stepCounter,
      events: [],
      taskStatus: "waiting_interaction",
      runStatus: "waiting",
      interactions: pendingApprovals.map((pa) => ({
        toolCallId: pa.toolCallId,
        kind: "approval" as const,
        title: `Approve tool '${pa.toolName}'`,
        payload: {
          toolName: pa.toolName,
          args: pa.args,
          reason: pa.reason ?? "Approval required by security policy",
        },
      })),
      outbox: pendingApprovals.map((pa) => ({
        channel: "desktop",
        payload: {
          type: "interaction.requested",
          userId: ctx.userId,
          taskId: ctx.task.id,
          title: `Approval needed: ${pa.toolName}`,
        },
      })),
    });
    for (let i = 0; i < interactions.length; i++) {
      const rec = interactions[i]!;
      const pa = pendingApprovals[i]!;
      const meta = approvalMetaByCallId.get(pa.toolCallId);
      const evtPayload = {
        interactionId: rec.id,
        kind: "approval",
        title: rec.title,
        toolName: pa.toolName,
        reason: pa.reason ?? "Approval required by security policy",
        nodeId: meta?.nodeId ?? "pretool.approval",
        ...(meta?.guardId ? { guardId: meta.guardId } : {}),
        payload: pa,
      };
      const persisted = store.appendRunEvent(
        ctx.run.id,
        stepCounter,
        "interaction.requested",
        evtPayload,
      );
      emitPersisted(
        "interaction.requested",
        persisted.stepNo,
        persisted.seq,
        persisted.payload,
        persisted.createdAt,
      );
    }
    return {
      status: "waiting",
      text: finalText,
      interactionId: interactions[0]?.id,
      interactionIds: interactions.map((i) => i.id),
      usage: totalUsage,
    };
  }

  if (consecutiveToolErrors >= maxConsecutiveToolErrors) {
    const errMsg = `Aborted after ${consecutiveToolErrors} consecutive tool error steps`;
    return { status: "failed", text: finalText, error: errMsg, usage: totalUsage };
  }

  // Prefix-cache-preserving final summary when hitting maxSteps mid-tool-loop.
  if (
    stepCounter >= maxSteps &&
    lastStepHadToolCalls &&
    !finalText &&
    cfg.summarizeOnMaxSteps !== false
  ) {
    const summaryStream = streamText({
      model: cfg.model,
      system: effectiveSystem || undefined,
      messages: [
        ...lastStepMessages,
        {
          role: "user",
          content:
            "Step limit reached. Summarize what you accomplished and any remaining next steps without calling more tools.",
        },
      ],
      tools,
      toolChoice: "none",
      abortSignal: signal,
      stopWhen: isStepCount(1),
    });
    let summaryText = "";
    for await (const part of summaryStream.fullStream) {
      if (part.type === "text-delta") {
        summaryText += part.text;
        emitPersisted("text.delta", stepCounter + 1, 0, { delta: part.text });
      }
    }
    if (summaryText) {
      finalText = summaryText;
      stepCounter += 1;
      const committed = store.commitStepCheckpoint({
        runId: ctx.run.id,
        taskId: ctx.task.id,
        stepNo: stepCounter,
        events: [{ eventType: "text.message", payload: { role: "assistant", text: summaryText } }],
      });
      for (const e of committed.events) {
        emitPersisted(
          e.eventType as CanonicalEvent["type"],
          e.stepNo,
          e.seq,
          e.payload,
          e.createdAt,
        );
      }
    }
  }

  const latest = store.getTaskOrThrow(ctx.task.id);
  if (latest.status === "waiting_interaction") {
    return { status: "waiting", text: finalText, usage: totalUsage };
  }
  if (latest.status === "sleeping") {
    return { status: "sleeping", text: finalText, usage: totalUsage };
  }

  return { status: "completed", text: finalText, usage: totalUsage };
}
