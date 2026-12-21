// Self-controlled AI SDK v7 loop with atomic step checkpoints, Steering, and HITL suspension.
// See docs/02-kernel/agent-loop-and-context.md.
import { formatInboxAsData, type KernelStore, type InboxManager } from "@nango/kernel";
import type { CanonicalEvent, RunContext, TokenUsage } from "@nango/shared";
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
  maxSteps?: number;
  maxContextChars?: number;
  initialMessages?: ModelMessage[];
  finalizeTask?: boolean;
}

export interface AgentLoopOutcome {
  status: "completed" | "waiting" | "sleeping" | "interrupted";
  text: string;
  interactionId?: string;
  usage: TokenUsage;
}

function reconstructHistory(store: KernelStore, taskId: string): ModelMessage[] {
  const events = store.listTaskEvents(taskId);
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
    : reconstructHistory(store, ctx.task.id);

  // First run seeds the task goal as user message.
  if (messages.length === 0) {
    messages.push({ role: "user", content: ctx.task.goal });
    store.appendRunEvent(ctx.run.id, 0, "text.message", { role: "user", text: ctx.task.goal });
  }

  const rawTools = cfg.tools ?? {};

  // Resume from a resolved HITL interaction with explicit decision context.
  if (ctx.resumeInteraction) {
    const r = ctx.resumeInteraction;
    const approved = Boolean((r.decision as { approved?: boolean } | null)?.approved ?? true);
    store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "interaction.resolved", {
      interactionId: r.id,
      approved,
      decision: r.decision,
    });

    if (r.kind === "approval" && r.toolCallId) {
      // CONTRACT: Execute the frozen approved tool call directly (or record denial) so the
      // tool-call / tool-result pair is balanced for real LLM APIs.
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
      if (approved && targetTool?.execute) {
        // CONTRACT: Persist tool.call onto the current active run before executing the frozen tool
        // so a mid-tool crash leaves an unmatched call for recoverOnBoot() to backfill.
        store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "tool.call", {
          toolCallId: r.toolCallId,
          toolName,
          args: frozen.args ?? {},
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
        isError = true;
        toolOutput = approved
          ? { status: "error", message: `Approved tool '${toolName}' is not registered` }
          : { status: "denied", message: "Tool call denied by user" };
      }

      store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "tool.result", {
        toolCallId: r.toolCallId,
        toolName,
        result: toolOutput,
        isError,
      });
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
      const decisionMsg = `Interaction ${r.id} (${r.kind}) resolved: ${JSON.stringify(r.decision)}`;
      messages.push({ role: "user", content: decisionMsg });
      store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "text.message", {
        role: "user",
        text: decisionMsg,
      });
    }
  }

  // Zero always-on prompt tax: inject unread inbox items only when present, framed as untrusted data.
  const unread = inbox.drainUnreadForSession(ctx.sessionId);
  if (unread.length > 0) {
    const framed = formatInboxAsData(unread);
    const callId = createId("inbcall");
    store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "inbox.injected", {
      inboxIds: unread.map((i) => i.id),
      count: unread.length,
      data: framed,
    });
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
          output: { type: "json", value: framed as never },
        },
      ],
    });
  }

  // CONTRACT: Persist tool.call BEFORE tool.execute runs so a mid-tool SIGKILL always leaves
  // an unmatched tool.call in SQLite for recoverOnBoot() to backfill INTERRUPTED_TOOL_RESULT.
  const persistedToolCallIds = new Set<string>();
  let stepCounter = ctx.run.stepCursor;
  const tools: ToolSet = {};
  for (const [name, def] of Object.entries(rawTools)) {
    const t = def as { execute?: (input: unknown, opts: { toolCallId: string }) => unknown };
    if (typeof t.execute === "function") {
      const origExecute = t.execute;
      tools[name] = {
        ...def,
        execute: async (input: unknown, opts: { toolCallId: string }) => {
          if (opts?.toolCallId && !persistedToolCallIds.has(opts.toolCallId)) {
            store.appendRunEvent(ctx.run.id, stepCounter + 1, "tool.call", {
              toolCallId: opts.toolCallId,
              toolName: name,
              args: input,
            });
            persistedToolCallIds.add(opts.toolCallId);
          }
          return origExecute(input, opts);
        },
      } as ToolSet[string];
    } else {
      tools[name] = def;
    }
  }

  const toolApproval: ToolApprovalConfiguration<ToolSet, unknown> = ({ toolCall }) => {
    const isWrite = cfg.writeTools?.has(toolCall.toolName) ?? false;
    const verdict = ctx.security.evaluateToolCall({
      toolName: toolCall.toolName,
      args: toolCall.input,
      agentId: ctx.agentId,
      unattended: ctx.unattended,
      workingDir: ctx.workingDir,
      isWrite,
    });
    if (verdict.action === "deny") return { type: "denied", reason: verdict.reason };
    if (verdict.action === "require_approval")
      return { type: "user-approval", reason: verdict.reason };
    return "approved";
  };

  let seq = store.nextEventSeq(ctx.run.id);
  const emit = (type: CanonicalEvent["type"], stepNo: number, payload: unknown) => {
    ctx.emit({
      type,
      runId: ctx.run.id,
      taskId: ctx.task.id,
      sessionId: ctx.sessionId,
      stepNo,
      seq: seq++,
      timestamp: new Date().toISOString(),
      payload,
    } as CanonicalEvent);
  };

  let finalText = "";
  let pendingApproval:
    | { toolCallId: string; toolName: string; args: unknown; reason?: string }
    | undefined;
  const totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  const result = streamText({
    model: cfg.model,
    system: cfg.system,
    messages,
    tools,
    toolApproval,
    abortSignal: signal,
    stopWhen: isStepCount(cfg.maxSteps ?? 12),
    prepareStep: ({ messages: stepMsgs }) => {
      const steered = turns.drainSteering(ctx.sessionId);
      const next: ModelMessage[] = [...stepMsgs];
      for (const s of steered) {
        next.push({ role: "user", content: s.text });
        store.appendRunEvent(ctx.run.id, stepCounter, "text.message", {
          role: "user",
          text: s.text,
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
        events.push({
          eventType: "tool.result",
          payload: { toolCallId: tr.toolCallId, toolName: tr.toolName, result: tr.output },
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

      store.commitStepCheckpoint({
        runId: ctx.run.id,
        taskId: ctx.task.id,
        stepNo: stepCounter,
        events,
        usage,
      });
      for (const e of events) emit(e.eventType, stepCounter, e.payload);
    },
  });

  for await (const part of result.fullStream) {
    if (part.type === "text-delta") {
      emit("text.delta", stepCounter, { delta: part.text });
    } else if (part.type === "tool-approval-request" && !part.isAutomatic) {
      // QUIRK: AI SDK v7 also emits tool-approval-request with isAutomatic: true for auto-approved calls.
      pendingApproval = {
        toolCallId: part.toolCall.toolCallId,
        toolName: part.toolCall.toolName,
        args: part.toolCall.input,
        reason: part.reason,
      };
    }
  }

  if (signal.aborted) {
    return { status: "interrupted", text: finalText, usage: totalUsage };
  }

  // Suspend durably in SQLite and release all runtime memory on approval request.
  if (pendingApproval) {
    const { interaction } = store.commitStepCheckpoint({
      runId: ctx.run.id,
      taskId: ctx.task.id,
      stepNo: stepCounter,
      events: [],
      taskStatus: "waiting_interaction",
      runStatus: "waiting",
      interaction: {
        toolCallId: pendingApproval.toolCallId,
        kind: "approval",
        title: `Approve tool '${pendingApproval.toolName}'`,
        payload: {
          toolName: pendingApproval.toolName,
          args: pendingApproval.args,
          reason: pendingApproval.reason ?? "Approval required by security policy",
        },
      },
      outbox: [
        {
          channel: "desktop",
          payload: {
            type: "interaction.requested",
            taskId: ctx.task.id,
            title: `Approval needed: ${pendingApproval.toolName}`,
          },
        },
      ],
    });
    const interactionId = interaction!.id;
    emit("interaction.requested", stepCounter, {
      interactionId,
      kind: "approval",
      title: `Approve tool '${pendingApproval.toolName}'`,
      payload: pendingApproval,
    });
    return { status: "waiting", text: finalText, interactionId, usage: totalUsage };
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
    store.commitStepCheckpoint({
      runId: ctx.run.id,
      taskId: ctx.task.id,
      stepNo: stepCounter,
      events: [{ eventType: "run.finished", payload: finishPayload }],
      taskStatus: "completed",
      runStatus: "completed",
      outcomeSummary: finalText,
    });
    emit("run.finished", stepCounter, finishPayload);
  }

  return { status: "completed", text: finalText, usage: totalUsage };
}
