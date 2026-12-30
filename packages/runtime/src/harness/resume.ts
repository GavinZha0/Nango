// HITL interaction resume handling for AgentLoop (approvals, deferred ask/question/form results).
import type { KernelStore } from "@nango/kernel";
import {
  isToolOutcome,
  toToolModelOutput,
  toolError,
  type CanonicalEvent,
  type RunContext,
  type ToolRiskLevel,
} from "@nango/shared";
import type { ModelMessage, ToolSet } from "ai";
import type { InvokeContext, ToolInvoker } from "../tools/invoker.js";

export interface ResumeInteractionsParams {
  ctx: RunContext;
  store: KernelStore;
  invoker: ToolInvoker;
  rawTools: ToolSet;
  writeTools?: ReadonlySet<string>;
  toolRisks?: ReadonlyMap<string, ToolRiskLevel>;
  messages: ModelMessage[];
  eventIds?: Array<string | null>;
  baseInvokeCtx: (extra?: Partial<InvokeContext>) => InvokeContext;
  emitPersisted: (
    type: CanonicalEvent["type"],
    stepNo: number,
    seq: number,
    payload: unknown,
    timestamp?: string,
  ) => void;
}

export async function applyResumeInteractions(params: ResumeInteractionsParams): Promise<void> {
  const {
    ctx,
    store,
    invoker,
    rawTools,
    writeTools,
    toolRisks,
    messages,
    eventIds,
    baseInvokeCtx,
    emitPersisted,
  } = params;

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
      let durationMs = 0;
      let blobRef: unknown;
      if (approved && targetTool?.execute) {
        // SECURITY: Route HITL approval resume through ToolInvoker so Layer 1 & current deny rules
        // are rechecked after the wait, and timeout/redaction/output-bounding match normal calls.
        const execTool = targetTool.execute;
        const outcome = await invoker.invoke(
          {
            toolCallId: r.toolCallId,
            name: toolName,
            args: frozen.args ?? {},
            isWrite: writeTools?.has(toolName) ?? false,
            riskLevel: toolRisks?.get(toolName),
          },
          baseInvokeCtx({
            approvalReceipt: { interactionId: r.id, toolName },
          }),
          async (args, execSignal) =>
            execTool(args, {
              toolCallId: r.toolCallId!,
              messages,
              abortSignal: execSignal,
            }),
          {
            onBeforeExecute: () => {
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
            },
          },
        );
        if (outcome.kind === "denied") {
          isError = true;
          durationMs = outcome.durationMs;
          toolOutput = toolError("POLICY_DENIED", outcome.reason);
          const deniedEvt = store.db.tx(() => {
            store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "interaction.resolved", {
              interactionId: r.id,
              approved,
              decision: r.decision,
            });
            return store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "policy.denied", {
              toolCallId: r.toolCallId,
              toolName,
              reason: outcome.reason,
              nodeId: outcome.checkpoint ?? "pretool.approval",
              ...(outcome.guardId ? { guardId: outcome.guardId } : {}),
            });
          });
          emitPersisted(
            "policy.denied",
            deniedEvt.stepNo,
            deniedEvt.seq,
            deniedEvt.payload,
            deniedEvt.createdAt,
          );
        } else if (outcome.kind === "result") {
          toolOutput = outcome.output;
          isError = outcome.isError;
          durationMs = outcome.durationMs;
          blobRef = outcome.blobRef;
        } else {
          isError = true;
          toolOutput = toolError("APPROVAL_DENIED", outcome.reason);
        }
      } else {
        store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "interaction.resolved", {
          interactionId: r.id,
          approved,
          decision: r.decision,
        });
        isError = true;
        toolOutput = approved
          ? toolError("NOT_FOUND", `Approved tool '${toolName}' is not registered`)
          : toolError("APPROVAL_DENIED", "Tool call denied by user");
      }

      const unwrappedResult = isToolOutcome(toolOutput)
        ? toolOutput.ok
          ? toolOutput.data
          : toolOutput.error
        : toolOutput;
      const resEvt = store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "tool.result", {
        toolCallId: r.toolCallId,
        toolName,
        ok: !isError,
        result: unwrappedResult,
        isError,
        durationMs,
        ...(blobRef ? { blobRef } : {}),
      });
      emitPersisted("tool.result", resEvt.stepNo, resEvt.seq, resEvt.payload, resEvt.createdAt);
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: r.toolCallId,
            toolName,
            output: toToolModelOutput(toolOutput),
          },
        ],
      });
      eventIds?.push(resEvt.id);
    } else if (r.toolCallId) {
      // Tool-originated ask/question/form returns its human answer as a deferred tool-result
      // correlated to the original toolCallId (never as an uncorrelated user message).
      const { resolvedEvt, resEvt } = store.db.tx(() => {
        const resolved = store.appendRunEvent(
          ctx.run.id,
          ctx.run.stepCursor,
          "interaction.resolved",
          {
            interactionId: r.id,
            approved,
            decision: r.decision,
          },
        );
        const toolRes = store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "tool.result", {
          toolCallId: r.toolCallId,
          toolName: "ask",
          ok: true,
          result: r.decision ?? null,
          isError: false,
        });
        return { resolvedEvt: resolved, resEvt: toolRes };
      });
      emitPersisted(
        "interaction.resolved",
        resolvedEvt.stepNo,
        resolvedEvt.seq,
        resolvedEvt.payload,
        resolvedEvt.createdAt,
      );
      emitPersisted("tool.result", resEvt.stepNo, resEvt.seq, resEvt.payload, resEvt.createdAt);
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: r.toolCallId,
            toolName: "ask",
            output: { type: "json", value: (r.decision ?? null) as never },
          },
        ],
      });
      eventIds?.push(resEvt.id);
    } else {
      store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "interaction.resolved", {
        interactionId: r.id,
        approved,
        decision: r.decision,
      });
      const decisionMsg = `Interaction ${r.id} (${r.kind}) resolved: ${JSON.stringify(r.decision)}`;
      messages.push({ role: "user", content: decisionMsg });
      const msgEvt = store.appendRunEvent(ctx.run.id, ctx.run.stepCursor, "text.message", {
        role: "user",
        text: decisionMsg,
      });
      eventIds?.push(msgEvt.id);
    }
  }
}
