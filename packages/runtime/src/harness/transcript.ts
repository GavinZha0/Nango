// Authoritative model transcript reconstruction from step.messages checkpoints, with fallback for
// external executor and approval-resume events.
import type { KernelStore } from "@nango/kernel";
import {
  isToolErrorOutcome,
  toToolModelOutput,
  toolError,
  type MessageAttachment,
  type RunContext,
} from "@nango/shared";
import type { ModelMessage } from "ai";

const BLOB_PATH_RE = /^\d{4}-\d{2}\/[a-f0-9]{64}$/;

export function buildUserMessageContent(
  store: KernelStore,
  text: string,
  attachments?: MessageAttachment[],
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

function collectToolResultIdsFromMessages(
  msgs: readonly ModelMessage[],
  target: Set<string>,
): void {
  for (const m of msgs) {
    if (m.role !== "tool" || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part && typeof part === "object" && "type" in part && part.type === "tool-result") {
        const id = (part as { toolCallId?: unknown }).toolCallId;
        if (typeof id === "string" && id) target.add(id);
      }
    }
  }
}

function collectToolCallIdsFromAssistant(msg: ModelMessage): Array<{ id: string; name: string }> {
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return [];
  const calls: Array<{ id: string; name: string }> = [];
  for (const part of msg.content) {
    if (part && typeof part === "object" && "type" in part && part.type === "tool-call") {
      const p = part as { toolCallId?: unknown; toolName?: unknown };
      if (typeof p.toolCallId === "string" && p.toolCallId) {
        calls.push({
          id: p.toolCallId,
          name: typeof p.toolName === "string" ? p.toolName : "tool",
        });
      }
    }
  }
  return calls;
}

// QUIRK: AI SDK v7 emits ephemeral `tool-approval-request` / `tool-approval-response` parts in
// response.messages; replaying them on a resumed streamText() fails collectToolApprovals when the
// trailing message is role="tool". Strip them so only durable tool-call / tool-result parts remain.
function sanitizeStepMessage(msg: ModelMessage): ModelMessage | null {
  if (!Array.isArray(msg.content)) return msg;
  const filtered = msg.content.filter((part) => {
    if (!part || typeof part !== "object" || !("type" in part)) return true;
    return part.type !== "tool-approval-request" && part.type !== "tool-approval-response";
  });
  if (filtered.length === 0) return null;
  return { ...msg, content: filtered } as ModelMessage;
}

export function reconstructTranscript(
  store: KernelStore,
  ctx: RunContext,
): {
  messages: ModelMessage[];
  eventIds: Array<string | null>;
  lastInputTokens: number;
  lastMeasuredMessageCount: number;
} {
  const session = store.getSession(ctx.sessionId);
  const events =
    ctx.task.parentTaskId === null
      ? store.listMainSessionEvents(ctx.sessionId, session?.compactedBeforeEventId)
      : store.listTaskEvents(ctx.task.id);

  const messages: ModelMessage[] = [];
  const eventIds: Array<string | null> = [];
  const seenToolCalls = new Set<string>();
  const completedToolCalls = new Set<string>();
  const transcriptToolResultIds = new Set<string>();
  const resumingCallIds = new Set<string>();
  const stepsWithTranscript = new Set<string>();

  for (const r of ctx.resumeInteractions) {
    if (r.toolCallId) {
      resumingCallIds.add(r.toolCallId);
    }
  }

  for (const e of events) {
    if (e.eventType === "step.messages") {
      stepsWithTranscript.add(`${e.runId}:${e.stepNo}`);
      const payload = (e.payload ?? {}) as { messages?: ModelMessage[] };
      if (Array.isArray(payload.messages)) {
        collectToolResultIdsFromMessages(payload.messages, completedToolCalls);
        collectToolResultIdsFromMessages(payload.messages, transcriptToolResultIds);
      }
    } else if (e.eventType === "tool.result") {
      const p = (e.payload ?? {}) as Record<string, unknown>;
      if (p.toolCallId) completedToolCalls.add(String(p.toolCallId));
    }
  }

  const emittedToolResults = new Set<string>();
  let lastInputTokens = 0;
  let lastMeasuredMessageCount = 0;

  for (const e of events) {
    const p = (e.payload ?? {}) as Record<string, unknown>;
    const stepKey = `${e.runId}:${e.stepNo}`;

    if (e.eventType === "step.messages") {
      // Use the most recent step's inputTokens; reset to 0 when absent so compaction falls back to char estimation.
      lastInputTokens = typeof p.inputTokens === "number" && p.inputTokens > 0 ? p.inputTokens : 0;
      // inputTokens measures the prompt sent into this step (before appending this step's response messages).
      lastMeasuredMessageCount = lastInputTokens > 0 ? messages.length : 0;
      const stepMsgs = Array.isArray(p.messages) ? (p.messages as ModelMessage[]) : [];
      for (const rawMsg of stepMsgs) {
        const m = sanitizeStepMessage(rawMsg);
        if (!m) continue;
        messages.push(m);
        eventIds.push(e.id);
        if (m.role === "assistant") {
          const calls = collectToolCallIdsFromAssistant(m);
          for (const c of calls) {
            seenToolCalls.add(c.id);
            if (!completedToolCalls.has(c.id) && !resumingCallIds.has(c.id)) {
              messages.push({
                role: "tool",
                content: [
                  {
                    type: "tool-result",
                    toolCallId: c.id,
                    toolName: c.name,
                    output: {
                      type: "error-json",
                      value: toolError(
                        "INTERRUPTED",
                        "Tool call failed or was interrupted before recording a result.",
                        { hint: "Verify external state before deciding whether to retry." },
                      ).error as never,
                    },
                  },
                ],
              });
              eventIds.push(e.id);
              emittedToolResults.add(c.id);
            }
          }
        } else if (m.role === "tool" && Array.isArray(m.content)) {
          for (const part of m.content) {
            if (part && typeof part === "object" && "type" in part && part.type === "tool-result") {
              const id = (part as { toolCallId?: unknown }).toolCallId;
              if (typeof id === "string" && id) emittedToolResults.add(id);
            }
          }
        }
      }
      continue;
    }

    if (e.eventType === "text.message") {
      const role = p.role as "user" | "assistant" | "system";
      const text = String(p.text ?? "");
      if (role === "user") {
        const attachments = Array.isArray(p.attachments)
          ? (p.attachments as MessageAttachment[])
          : undefined;
        messages.push({ role: "user", content: buildUserMessageContent(store, text, attachments) });
        eventIds.push(e.id);
      } else if ((role === "assistant" || role === "system") && !stepsWithTranscript.has(stepKey)) {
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
      if (stepsWithTranscript.has(stepKey)) continue;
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
      // except calls whose resolved interaction is about to be executed/recorded in this resume turn.
      if (!completedToolCalls.has(callId) && !resumingCallIds.has(callId)) {
        messages.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: callId,
              toolName,
              output: {
                type: "error-json",
                value: toolError(
                  "INTERRUPTED",
                  "Tool call failed or was interrupted before recording a result.",
                  { hint: "Verify external state before deciding whether to retry." },
                ).error as never,
              },
            },
          ],
        });
        eventIds.push(e.id);
        emittedToolResults.add(callId);
      }
    } else if (e.eventType === "tool.result") {
      const callId = String(p.toolCallId);
      if (
        resumingCallIds.has(callId) ||
        transcriptToolResultIds.has(callId) ||
        emittedToolResults.has(callId)
      ) {
        continue;
      }
      emittedToolResults.add(callId);
      const rawRes = p.result ?? null;
      const isErr = p.ok === false;
      let modelOut: ReturnType<typeof toToolModelOutput>;
      if (isErr && !isToolErrorOutcome(rawRes)) {
        const errObj =
          rawRes && typeof rawRes === "object" ? (rawRes as Record<string, unknown>) : null;
        if (errObj && typeof errObj.code === "string" && typeof errObj.message === "string") {
          modelOut = toToolModelOutput({
            ok: false,
            error: {
              code: errObj.code as never,
              message: errObj.message,
              ...(typeof errObj.hint === "string" ? { hint: errObj.hint } : {}),
            },
          });
        } else {
          modelOut = { type: "error-json" as const, value: rawRes as never };
        }
      } else {
        modelOut = toToolModelOutput(rawRes);
      }
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: callId,
            toolName: String(p.toolName),
            output: modelOut,
          },
        ],
      });
      eventIds.push(e.id);
    }
  }

  return { messages, eventIds, lastInputTokens, lastMeasuredMessageCount };
}
