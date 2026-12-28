// Self-controlled AI SDK v7 loop with atomic checkpoints, durable steering, RW tool barrier, and HITL.
import { formatInboxAsData, type InboxManager, type KernelStore } from "@nango/kernel";
import type {
  CanonicalEvent,
  InboxRecord,
  MessageAttachment,
  RunContext,
  TokenUsage,
  ToolRiskLevel,
} from "@nango/shared";
import { DEFAULT_MAX_STEPS, createId } from "@nango/shared";
import {
  isStepCount,
  streamText,
  type LanguageModel,
  type ModelMessage,
  type ToolApprovalConfiguration,
  type ToolSet,
} from "ai";
import { formatLlmError } from "../llm/provider.js";
import { compactMessages } from "./compaction.js";

export interface AgentLoopConfig {
  store: KernelStore;
  inbox: InboxManager;
  model: LanguageModel;
  system?: string;
  tools?: ToolSet;
  writeTools?: ReadonlySet<string>;
  approvalTools?: ReadonlySet<string>;
  toolRisks?: ReadonlyMap<string, ToolRiskLevel>;
  maxSteps?: number;
  maxConsecutiveToolErrors?: number;
  maxContextChars?: number;
  resolveCallToolMeta?: (
    toolName: string,
  ) => { isWrite?: boolean; requiresApproval?: boolean; riskLevel?: ToolRiskLevel } | undefined;
  sanitizeToolOutput?: (toolName: string, output: unknown) => unknown;
  initialMessages?: ModelMessage[];
  finalizeTask?: boolean;
}

export interface AgentLoopOutcome {
  status: "completed" | "waiting" | "sleeping" | "interrupted" | "failed";
  text: string;
  interactionId?: string;
  interactionIds?: string[];
  error?: string;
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

function isToolOutputError(output: unknown): boolean {
  if (!output || typeof output !== "object") return false;
  const o = output as { isError?: unknown; status?: unknown };
  return o.isError === true || o.status === "error" || o.status === "denied";
}

const BLOB_PATH_RE = /^\d{4}-\d{2}\/[a-f0-9]{64}$/;

function buildUserMessageContent(
  store: KernelStore,
  text: string,
  attachments?: readonly MessageAttachment[],
):
  | string
  | Array<{ type: "text"; text: string } | { type: "file"; data: Uint8Array; mediaType: string }> {
  if (!attachments || attachments.length === 0) return text;
  const parts: Array<
    { type: "text"; text: string } | { type: "file"; data: Uint8Array; mediaType: string }
  > = [];
  if (text) parts.push({ type: "text", text });
  for (const att of attachments) {
    if (!att.mimeType.startsWith("image/") || !BLOB_PATH_RE.test(att.blobPath)) continue;
    try {
      const bytes = store.blobs.readBytes({
        blobId: "",
        path: att.blobPath,
        sha256: "",
        sizeBytes: att.sizeBytes,
        preview: "",
        contentType: att.mimeType,
      });
      parts.push({ type: "file", data: new Uint8Array(bytes), mediaType: att.mimeType });
    } catch {
      parts.push({ type: "text", text: `[Missing image attachment: ${att.name}]` });
    }
  }
  return parts.length > 0 ? parts : text;
}

function reconstructHistory(
  store: KernelStore,
  ctx: RunContext,
): { messages: ModelMessage[]; eventIds: Array<string | null> } {
  const session = store.getSession(ctx.sessionId);
  const events =
    ctx.task.parentTaskId === null
      ? store.listMainSessionEvents(ctx.sessionId, session?.compactedBeforeEventId)
      : store.listTaskEvents(ctx.task.id);
  const messages: ModelMessage[] = [];
  const eventIds: Array<string | null> = [];
  const seenToolCalls = new Set<string>();
  const completedToolCalls = new Set<string>();
  const resumingApprovalCallIds = new Set<string>();
  for (const r of ctx.resumeInteractions) {
    if (r.kind === "approval" && r.toolCallId) {
      resumingApprovalCallIds.add(r.toolCallId);
    }
  }
  for (const e of events) {
    if (e.eventType === "tool.result") {
      const p = (e.payload ?? {}) as Record<string, unknown>;
      if (p.toolCallId) completedToolCalls.add(String(p.toolCallId));
    }
  }

  for (const e of events) {
    const p = e.payload as Record<string, unknown>;
    if (e.eventType === "text.message") {
      const role = p.role as "user" | "assistant" | "system";
      const text = String(p.text ?? "");
      if (role === "user") {
        const attachments = Array.isArray(p.attachments)
          ? (p.attachments as MessageAttachment[])
          : undefined;
        messages.push({ role: "user", content: buildUserMessageContent(store, text, attachments) });
        eventIds.push(e.id);
      } else if (role === "assistant" || role === "system") {
        messages.push({ role, content: text });
        eventIds.push(e.id);
      }
    } else if (e.eventType === "inbox.injected") {
      const data = p.data ?? p;
      messages.push({
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: `inb_${e.id}`, toolName: "read_inbox", input: {} },
        ],
      });
      eventIds.push(e.id);
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: `inb_${e.id}`,
            toolName: "read_inbox",
            output: { type: "json", value: data as never },
          },
        ],
      });
      eventIds.push(e.id);
    } else if (e.eventType === "tool.call") {
      const callId = String(p.toolCallId);
      if (seenToolCalls.has(callId)) continue;
      seenToolCalls.add(callId);
      const toolName = String(p.toolName);
      messages.push({
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: callId,
            toolName,
            input: p.args ?? {},
          },
        ],
      });
      eventIds.push(e.id);
      // CONTRACT: Never send an unmatched tool-call to the LLM API (prevents AI_MissingToolResultsError),
      // except calls whose resolved approval is about to be executed/recorded in this resume turn.
      if (!completedToolCalls.has(callId) && !resumingApprovalCallIds.has(callId)) {
        messages.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: callId,
              toolName,
              output: {
                type: "json",
                value: {
                  isError: true,
                  status: "error",
                  message: "Tool call failed or was interrupted before recording a result.",
                } as never,
              },
            },
          ],
        });
      }
    } else if (e.eventType === "tool.result") {
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: String(p.toolCallId),
            toolName: String(p.toolName),
            output: { type: "json", value: (p.result ?? null) as never },
          },
        ],
      });
      eventIds.push(e.id);
    }
  }
  return { messages, eventIds };
}

function appendInboxMessages(
  target: ModelMessage[],
  store: KernelStore,
  runId: string,
  stepNo: number,
  items: InboxRecord[],
): void {
  if (items.length === 0) return;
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
    store.appendRunEvent(runId, stepNo, "text.message", { role: "user", text });
  }
  if (externalItems.length > 0) {
    const data = formatInboxAsData(externalItems);
    store.appendRunEvent(runId, stepNo, "inbox.injected", {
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
  }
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
    ? { messages: [...cfg.initialMessages], eventIds: [] as Array<string | null> }
    : reconstructHistory(store, ctx);
  const messages = reconstructed.messages;
  const historyEventIds = reconstructed.eventIds;

  const currentTaskEvents = store.listTaskEvents(ctx.task.id);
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
  }

  const rawTools = cfg.tools ?? {};
  const sanitize = cfg.sanitizeToolOutput;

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
  for (const r of ctx.resumeInteractions) {
    // SECURITY: Fail-closed — approval must be explicitly true.
    const approved = (r.decision as { approved?: boolean } | null)?.approved === true;

    if (r.kind === "approval" && r.toolCallId) {
      const frozen = (r.payload ?? {}) as { toolName?: string; args?: unknown };
      const toolName = frozen.toolName ?? "unknown";
      const targetTool = rawTools[toolName] as
        | {
            execute?: (
              input: unknown,
              opts: { toolCallId: string; messages: ModelMessage[]; abortSignal: AbortSignal },
            ) => Promise<unknown>;
          }
        | undefined;

      let toolOutput: unknown;
      let isError = false;
      const startMs = Date.now();
      if (approved && targetTool?.execute) {
        // CONTRACT: Record interaction.resolved + tool.call atomically before executing so a mid-tool crash backfills.
        store.db.tx(() => {
          store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "interaction.resolved", {
            interactionId: r.id,
            approved,
            decision: r.decision,
          });
          store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "tool.call", {
            toolCallId: r.toolCallId,
            toolName,
            args: frozen.args ?? {},
          });
        });
        try {
          const rawOut = await targetTool.execute(frozen.args ?? {}, {
            toolCallId: r.toolCallId,
            messages,
            abortSignal: signal,
          });
          toolOutput = sanitize ? sanitize(toolName, rawOut) : rawOut;
          isError = isToolOutputError(toolOutput);
        } catch (err) {
          isError = true;
          toolOutput = {
            status: "error",
            message: err instanceof Error ? err.message : String(err),
          };
        }
      } else {
        store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "interaction.resolved", {
          interactionId: r.id,
          approved,
          decision: r.decision,
        });
        isError = true;
        toolOutput = approved
          ? { status: "error", message: `Approved tool '${toolName}' is not registered` }
          : { status: "denied", message: "Tool call denied by user" };
      }

      const durationMs = Date.now() - startMs;
      const resEvt = store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "tool.result", {
        toolCallId: r.toolCallId,
        toolName,
        result: toolOutput,
        isError,
        durationMs,
      });
      emitPersisted("tool.result", resEvt.stepNo, resEvt.seq, resEvt.payload, resEvt.createdAt);
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: r.toolCallId,
            toolName,
            output: { type: "json", value: (toolOutput ?? null) as never },
          },
        ],
      });
    } else {
      store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "interaction.resolved", {
        interactionId: r.id,
        approved,
        decision: r.decision,
      });
      const decisionMsg = `Interaction ${r.id} (${r.kind}) resolved: ${JSON.stringify(r.decision)}`;
      messages.push({ role: "user", content: decisionMsg });
      store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "text.message", {
        role: "user",
        text: decisionMsg,
      });
    }
  }

  // Zero always-on prompt tax: inject unread inbox items only when present.
  store.db.tx(() => {
    const items = inbox.drainUnreadForSession(ctx.sessionId);
    appendInboxMessages(messages, store, ctx.run.id, ctx.run.stepCursor, items);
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
      tools[name] = {
        ...def,
        execute: async (input: unknown, opts: { toolCallId: string }) => {
          if (checkRunSuspended()) {
            return { isError: true, status: "skipped", message: "Task already suspended" };
          }
          const runTool = async () => {
            if (checkRunSuspended()) {
              return { isError: true, status: "skipped", message: "Task already suspended" };
            }
            if (opts?.toolCallId) {
              toolStartTimes.set(opts.toolCallId, Date.now());
              if (!persistedToolCallIds.has(opts.toolCallId)) {
                const tcEvt = store.appendRunEvent(ctx.run.id, stepCounter + 1, "tool.call", {
                  toolCallId: opts.toolCallId,
                  toolName: name,
                  args: input,
                });
                persistedToolCallIds.add(opts.toolCallId);
                emitPersisted("tool.call", tcEvt.stepNo, tcEvt.seq, tcEvt.payload, tcEvt.createdAt);
              }
            }
            try {
              const rawOut = await origExecute(input, opts);
              checkRunSuspended();
              return sanitize ? sanitize(name, rawOut) : rawOut;
            } catch (err) {
              checkRunSuspended();
              const msg = err instanceof Error ? err.message : String(err);
              const safeMsg = sanitize ? String(sanitize(name, msg)) : msg;
              return { isError: true, status: "error", message: safeMsg };
            }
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
    // SECURITY: Unwrap Smart Mode call_tool so SecurityGateway evaluates the real underlying tool & args.
    let effectiveName = toolCall.toolName;
    let effectiveArgs: unknown = toolCall.input;
    let metaOverride:
      | { isWrite?: boolean; requiresApproval?: boolean; riskLevel?: ToolRiskLevel }
      | undefined;
    if (toolCall.toolName === "call_tool" && toolCall.input && typeof toolCall.input === "object") {
      const wrapped = toolCall.input as { toolName?: unknown; args?: unknown };
      if (typeof wrapped.toolName === "string" && wrapped.toolName.length > 0) {
        effectiveName = wrapped.toolName;
        effectiveArgs = wrapped.args ?? {};
        metaOverride = cfg.resolveCallToolMeta?.(effectiveName);
      }
    }
    const isWrite = metaOverride?.isWrite ?? cfg.writeTools?.has(effectiveName) ?? false;
    const requiresApproval =
      metaOverride?.requiresApproval ?? cfg.approvalTools?.has(effectiveName) ?? false;
    const riskLevel = metaOverride?.riskLevel ?? cfg.toolRisks?.get(effectiveName);
    const verdict = ctx.security.evaluateToolCall({
      toolName: effectiveName,
      args: effectiveArgs,
      agentId: ctx.agentId,
      unattended: ctx.unattended,
      workingDir: ctx.workingDir,
      isWrite,
      requiresApproval,
      riskLevel,
    });
    if (verdict.action === "deny") {
      deniedToolCalls.set(toolCall.toolCallId, verdict.reason);
      const deniedEvt = store.appendRunEvent(ctx.run.id, stepCounter + 1, "policy.denied", {
        toolCallId: toolCall.toolCallId,
        toolName: effectiveName,
        reason: verdict.reason,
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
    if (verdict.action === "require_approval")
      return { type: "user-approval", reason: verdict.reason };
    return "approved";
  };

  const sessionRec = store.getSession(ctx.sessionId);
  const effectiveSystem = [
    cfg.system,
    sessionRec?.handoffSummary ? `## Handoff Summary\n${sessionRec.handoffSummary}` : undefined,
    sessionRec?.compactionSummary
      ? `## Earlier Context Summary\n${sessionRec.compactionSummary}`
      : undefined,
  ]
    .filter(Boolean)
    .join("\n\n");

  let finalText = "";
  let stepReasoningText = "";
  let stepReasoningStartMs: number | null = null;
  let stepReasoningEndMs: number | null = null;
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
      store.db.tx(() => {
        const items = inbox.drainSteeringForSession(ctx.sessionId);
        appendInboxMessages(next, store, ctx.run.id, stepCounter, items);
      });
      const {
        messages: compacted,
        compacted: didCompact,
        summary,
        compactedCount,
      } = compactMessages(next, {
        maxChars: cfg.maxContextChars,
      });
      if (didCompact && summary) {
        const watermarkIdx = Math.min(compactedCount - 1, historyEventIds.length - 1);
        const watermarkId = watermarkIdx >= 0 ? (historyEventIds[watermarkIdx] ?? null) : undefined;
        store.updateSession(ctx.sessionId, {
          compactionSummary: summary,
          ...(watermarkId ? { compactedBeforeEventId: watermarkId } : {}),
        });
      }
      lastStepMessages = compacted;
      return { messages: compacted };
    },
    onStepEnd: (step) => {
      stepCounter += 1;
      lastStepHadToolCalls = step.toolCalls.length > 0;
      const events: Array<{ eventType: CanonicalEvent["type"]; payload: unknown }> = [];
      if (stepReasoningText.trim()) {
        const endMs = stepReasoningEndMs ?? Date.now();
        const durationMs = stepReasoningStartMs
          ? Math.max(0, endMs - stepReasoningStartMs)
          : undefined;
        events.push({
          eventType: "reasoning.message",
          payload: {
            text: stepReasoningText,
            ...(durationMs !== undefined ? { durationMs } : {}),
          },
        });
      }
      stepReasoningText = "";
      stepReasoningStartMs = null;
      stepReasoningEndMs = null;
      if (step.text) {
        finalText = step.text;
        events.push({ eventType: "text.message", payload: { role: "assistant", text: step.text } });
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
      const resolvedToolCallIds = new Set<string>();
      let stepErrors = 0;
      let stepOutcomes = 0;
      for (const tr of step.toolResults) {
        resolvedToolCallIds.add(tr.toolCallId);
        stepOutcomes++;
        const started = toolStartTimes.get(tr.toolCallId);
        const durationMs = started ? Date.now() - started : undefined;
        toolStartTimes.delete(tr.toolCallId);
        const isErr = isToolOutputError(tr.output);
        if (isErr) stepErrors++;
        events.push({
          eventType: "tool.result",
          payload: {
            toolCallId: tr.toolCallId,
            toolName: tr.toolName,
            result: tr.output,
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
              result: { isError: true, status: "denied", message: deniedReason },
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
              result: { isError: true, status: "error", message: errMsg },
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
      totalUsage.inputTokens += usage.inputTokens;
      totalUsage.outputTokens += usage.outputTokens;
      totalUsage.totalTokens += usage.totalTokens;

      const committed = store.commitStepCheckpoint({
        runId: ctx.run.id,
        taskId: ctx.task.id,
        stepNo: stepCounter,
        events,
        usage,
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
    },
  });

  let streamError: unknown = null;
  for await (const part of result.fullStream) {
    if (part.type === "error") {
      streamError = part.error;
      break;
    } else if (part.type === "reasoning-delta") {
      if (stepReasoningStartMs === null) stepReasoningStartMs = Date.now();
      stepReasoningEndMs = null;
      stepReasoningText += part.text;
      emitPersisted("reasoning.delta", stepCounter, 0, { delta: part.text });
    } else if (part.type === "reasoning-end") {
      if (stepReasoningStartMs !== null && stepReasoningEndMs === null) {
        stepReasoningEndMs = Date.now();
      }
    } else if (part.type === "text-delta") {
      if (stepReasoningStartMs !== null && stepReasoningEndMs === null) {
        stepReasoningEndMs = Date.now();
      }
      emitPersisted("text.delta", stepCounter, 0, { delta: part.text });
    } else if (part.type === "tool-approval-request" && !part.isAutomatic) {
      // QUIRK: AI SDK v7 also emits tool-approval-request with isAutomatic: true for auto-approved calls.
      pendingApprovals.push({
        toolCallId: part.toolCall.toolCallId,
        toolName: part.toolCall.toolName,
        args: part.toolCall.input,
        reason: part.reason,
      });
    }
  }

  if (signal.aborted) {
    return { status: "interrupted", text: finalText, usage: totalUsage };
  }

  if (streamError !== null) {
    const formatted = formatLlmError(streamError);
    const failPayload = {
      error: formatted.message,
      code: formatted.code,
      title: formatted.title,
      ...(formatted.hint ? { hint: formatted.hint } : {}),
      ...(formatted.statusCode !== undefined ? { statusCode: formatted.statusCode } : {}),
      retryable: formatted.retryable,
      ...(formatted.details ? { details: formatted.details } : {}),
    };
    const committed = store.commitStepCheckpoint({
      runId: ctx.run.id,
      taskId: ctx.task.id,
      stepNo: stepCounter,
      events: [{ eventType: "run.failed", payload: failPayload }],
      taskStatus: "failed",
      runStatus: "failed",
      error: formatted.message,
    });
    const failEvt = committed.events[0];
    emitPersisted(
      "run.failed",
      stepCounter,
      failEvt?.seq ?? store.nextEventSeq(ctx.run.id),
      failPayload,
      failEvt?.createdAt,
    );
    return { status: "failed", text: finalText, error: formatted.message, usage: totalUsage };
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
      emitPersisted("interaction.requested", stepCounter, store.nextEventSeq(ctx.run.id), {
        interactionId: rec.id,
        kind: "approval",
        title: rec.title,
        payload: pa,
      });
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
    const committed = store.commitStepCheckpoint({
      runId: ctx.run.id,
      taskId: ctx.task.id,
      stepNo: stepCounter,
      events: [{ eventType: "run.failed", payload: { error: errMsg } }],
      taskStatus: "failed",
      runStatus: "failed",
      error: errMsg,
    });
    const failEvt = committed.events[0];
    emitPersisted(
      "run.failed",
      stepCounter,
      failEvt?.seq ?? store.nextEventSeq(ctx.run.id),
      { error: errMsg },
      failEvt?.createdAt,
    );
    return { status: "failed", text: finalText, error: errMsg, usage: totalUsage };
  }

  // Prefix-cache-preserving final summary when hitting maxSteps mid-tool-loop.
  if (stepCounter >= maxSteps && lastStepHadToolCalls && !finalText && cfg.finalizeTask !== false) {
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

  if (cfg.finalizeTask !== false) {
    const finishPayload = { status: "completed" as const, summary: finalText, usage: totalUsage };
    const committed = store.commitStepCheckpoint({
      runId: ctx.run.id,
      taskId: ctx.task.id,
      stepNo: stepCounter,
      events: [{ eventType: "run.finished", payload: finishPayload }],
      taskStatus: "completed",
      runStatus: "completed",
      outcomeSummary: finalText,
    });
    const finEvt = committed.events[0];
    emitPersisted(
      "run.finished",
      stepCounter,
      finEvt?.seq ?? store.nextEventSeq(ctx.run.id),
      finishPayload,
      finEvt?.createdAt,
    );
  }

  return { status: "completed", text: finalText, usage: totalUsage };
}
