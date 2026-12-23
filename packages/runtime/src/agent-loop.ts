// Self-controlled AI SDK v7 loop with atomic step checkpoints, Steering, and HITL suspension.
// See docs/02-kernel/agent-loop-and-context.md.
import { formatInboxAsData, type KernelStore, type InboxManager } from "@nango/kernel";
import type { CanonicalEvent, RunContext, TokenUsage, ToolRiskLevel } from "@nango/shared";
import { createId } from "@nango/shared";
import {
  isStepCount,
  streamText,
  type LanguageModel,
  type ModelMessage,
  type ToolApprovalConfiguration,
  type ToolSet,
} from "ai";
import { compactMessages } from "./compaction.js";
import type { TurnQueue } from "./steering.js";

export interface AgentLoopConfig {
  store: KernelStore;
  inbox: InboxManager;
  turns: TurnQueue;
  model: LanguageModel;
  system?: string;
  tools?: ToolSet;
  writeTools?: ReadonlySet<string>;
  toolRisks?: ReadonlyMap<string, ToolRiskLevel>;
  maxSteps?: number;
  maxContextChars?: number;
  initialMessages?: ModelMessage[];
  finalizeTask?: boolean;
}

export interface AgentLoopOutcome {
  status: "completed" | "waiting" | "sleeping" | "interrupted";
  text: string;
  interactionId?: string;
  interactionIds?: string[];
  usage: TokenUsage;
}

function reconstructHistory(store: KernelStore, ctx: RunContext): ModelMessage[] {
  // Top-level chat tasks reconstruct full main-thread session history; spawned subtasks stay isolated.
  const events =
    ctx.task.parentTaskId === null
      ? store.listMainSessionEvents(ctx.sessionId)
      : store.listTaskEvents(ctx.task.id);
  const messages: ModelMessage[] = [];
  const seenToolCalls = new Set<string>();
  for (const e of events) {
    const p = e.payload as Record<string, unknown>;
    if (e.eventType === "text.message") {
      const role = p.role as "user" | "assistant" | "system";
      if (role === "user" || role === "assistant" || role === "system") {
        messages.push({ role, content: String(p.text ?? "") });
      }
    } else if (e.eventType === "inbox.injected") {
      const data = p.data ?? p;
      messages.push({
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: `inb_${e.id}`, toolName: "read_inbox", input: {} },
        ],
      });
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
    } else if (e.eventType === "tool.call") {
      const callId = String(p.toolCallId);
      if (seenToolCalls.has(callId)) continue;
      seenToolCalls.add(callId);
      messages.push({
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: callId,
            toolName: String(p.toolName),
            input: p.args ?? {},
          },
        ],
      });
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
    }
  }
  return messages;
}

export async function runAgentLoop(
  ctx: RunContext,
  cfg: AgentLoopConfig,
  signal: AbortSignal,
): Promise<AgentLoopOutcome> {
  const { store, inbox, turns } = cfg;
  const messages: ModelMessage[] = cfg.initialMessages
    ? [...cfg.initialMessages]
    : reconstructHistory(store, ctx);

  // Seed this task's goal as a user turn if the task has no recorded user turn yet.
  const currentTaskEvents = store.listTaskEvents(ctx.task.id);
  const taskHasUserTurn = currentTaskEvents.some(
    (e) => e.eventType === "text.message" && (e.payload as { role?: string }).role === "user",
  );
  if (!cfg.initialMessages && !taskHasUserTurn) {
    messages.push({ role: "user", content: ctx.task.goal });
    store.appendRunEvent(ctx.run.id, 0, "text.message", { role: "user", text: ctx.task.goal });
  }

  const rawTools = cfg.tools ?? {};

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

  // Resume from one or more resolved HITL interactions (supports multi-tool approval in a single step).
  for (const r of ctx.resumeInteractions) {
    // SECURITY: Fail-closed — approval must be explicitly true.
    const approved = (r.decision as { approved?: boolean } | null)?.approved === true;

    if (r.kind === "approval" && r.toolCallId) {
      // CONTRACT: Execute the frozen approved tool call directly (or record denial) so every
      // tool-call / tool-result pair stays balanced for real LLM APIs.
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
        // CONTRACT: Atomically record interaction.resolved + tool.call before executing the frozen tool
        // so a mid-tool crash leaves an unmatched call for recoverOnBoot() to backfill.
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
          toolOutput = await targetTool.execute(frozen.args ?? {}, {
            toolCallId: r.toolCallId,
            messages,
            abortSignal: signal,
          });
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

  // Zero always-on prompt tax: inject unread inbox items only when present, framed as untrusted data.
  const initialInbox = store.db.tx(() => {
    const items = inbox.drainUnreadForSession(ctx.sessionId);
    if (items.length === 0) return null;
    const data = formatInboxAsData(items);
    store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "inbox.injected", {
      inboxIds: items.map((i) => i.id),
      count: items.length,
      data,
    });
    return data;
  });
  if (initialInbox) {
    const callId = createId("inbcall");
    messages.push({
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: callId, toolName: "read_inbox", input: {} }],
    });
    messages.push({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: callId,
          toolName: "read_inbox",
          output: { type: "json", value: initialInbox as never },
        },
      ],
    });
  }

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

  // CONTRACT: Persist tool.call BEFORE tool.execute runs so a mid-tool SIGKILL always leaves
  // an unmatched tool.call in SQLite for recoverOnBoot() to backfill INTERRUPTED_TOOL_RESULT.
  const persistedToolCallIds = new Set<string>();
  const toolStartTimes = new Map<string, number>();
  let stepCounter = ctx.run.stepCursor;
  const tools: ToolSet = {};
  for (const [name, def] of Object.entries(rawTools)) {
    const t = def as { execute?: (input: unknown, opts: { toolCallId: string }) => unknown };
    if (typeof t.execute === "function") {
      const origExecute = t.execute;
      tools[name] = {
        ...def,
        execute: async (input: unknown, opts: { toolCallId: string }) => {
          if (checkRunSuspended()) {
            return { isError: true, status: "skipped", message: "Task already suspended" };
          }
          if (opts?.toolCallId) {
            toolStartTimes.set(opts.toolCallId, Date.now());
            if (!persistedToolCallIds.has(opts.toolCallId)) {
              store.appendRunEvent(ctx.run.id, stepCounter + 1, "tool.call", {
                toolCallId: opts.toolCallId,
                toolName: name,
                args: input,
              });
              persistedToolCallIds.add(opts.toolCallId);
            }
          }
          const out = await origExecute(input, opts);
          checkRunSuspended();
          return out;
        },
      } as ToolSet[string];
    } else {
      tools[name] = def;
    }
  }

  const toolApproval: ToolApprovalConfiguration<ToolSet, unknown> = ({ toolCall }) => {
    if (checkRunSuspended()) {
      return { type: "denied", reason: "Task already suspended" };
    }
    const isWrite = cfg.writeTools?.has(toolCall.toolName) ?? false;
    const riskLevel = cfg.toolRisks?.get(toolCall.toolName);
    const verdict = ctx.security.evaluateToolCall({
      toolName: toolCall.toolName,
      args: toolCall.input,
      agentId: ctx.agentId,
      unattended: ctx.unattended,
      workingDir: ctx.workingDir,
      isWrite,
      riskLevel,
    });
    if (verdict.action === "deny") {
      const deniedEvt = store.appendRunEvent(ctx.run.id, stepCounter + 1, "policy.denied", {
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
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

  // Inject session summary (from Handoff or earlier Compaction) into system context when present.
  const sessionSummary = store.getSession(ctx.sessionId)?.summary;
  const effectiveSystem = [
    cfg.system,
    sessionSummary ? `## Session Summary\n${sessionSummary}` : undefined,
  ]
    .filter(Boolean)
    .join("\n\n");

  let finalText = "";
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
    stopWhen: [isStepCount(cfg.maxSteps ?? 12), () => checkRunSuspended() !== null],
    prepareStep: ({ messages: stepMsgs }) => {
      const steered = turns.drainSteering(ctx.sessionId);
      const steeredInbox = store.db.tx(() => {
        const items = inbox.drainSteeringForSession(ctx.sessionId);
        if (items.length === 0) return null;
        const data = formatInboxAsData(items);
        store.appendRunEvent(ctx.run.id, stepCounter, "inbox.injected", {
          inboxIds: items.map((i) => i.id),
          count: items.length,
          data,
        });
        return data;
      });
      const next: ModelMessage[] = [...stepMsgs];
      for (const s of steered) {
        next.push({ role: "user", content: s.text });
        store.appendRunEvent(ctx.run.id, stepCounter, "text.message", {
          role: "user",
          text: s.text,
        });
      }
      if (steeredInbox) {
        const callId = createId("inbstr");
        next.push({
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: callId, toolName: "read_inbox", input: {} }],
        });
        next.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: callId,
              toolName: "read_inbox",
              output: { type: "json", value: steeredInbox as never },
            },
          ],
        });
      }
      const {
        messages: compacted,
        compacted: didCompact,
        summary,
      } = compactMessages(next, {
        maxChars: cfg.maxContextChars,
      });
      if (didCompact && summary) {
        store.updateSession(ctx.sessionId, { summary });
      }
      return { messages: compacted };
    },
    onStepEnd: (step) => {
      stepCounter += 1;
      const events: Array<{ eventType: CanonicalEvent["type"]; payload: unknown }> = [];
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
      for (const tr of step.toolResults) {
        const started = toolStartTimes.get(tr.toolCallId);
        const durationMs = started ? Date.now() - started : undefined;
        toolStartTimes.delete(tr.toolCallId);
        events.push({
          eventType: "tool.result",
          payload: {
            toolCallId: tr.toolCallId,
            toolName: tr.toolName,
            result: tr.output,
            ...(durationMs !== undefined ? { durationMs } : {}),
          },
        });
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

  for await (const part of result.fullStream) {
    if (part.type === "text-delta") {
      // Streaming deltas are ephemeral (not persisted to run_event), so seq is 0.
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

  const suspended = checkRunSuspended();
  if (suspended !== null) {
    return { status: suspended, text: finalText, usage: totalUsage };
  }

  // Suspend durably in SQLite and release all runtime memory on approval request(s).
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

  // Check if a strategy primitive (ask / wait_for) already transitioned the task.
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
