// Helper utilities for AgentLoop: RW tool barrier, taint tracking, message sanitization, and inbox injection.
import { formatInboxAsData, type KernelStore } from "@nango/kernel";
import { createId, type InboxRecord, type RunContext, type RunEventRecord } from "@nango/shared";
import type { ModelMessage } from "ai";

// Read-concurrent, write-serialized barrier for tool calls within a single run.
export class ToolExecutionBarrier {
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
export function injectTurnContext(messages: ModelMessage[], turnContext: string): ModelMessage[] {
  const ctxMsg: ModelMessage = { role: "user", content: turnContext };
  const last = messages[messages.length - 1];
  if (last?.role === "user") {
    return [...messages.slice(0, -1), ctxMsg, last];
  }
  return [...messages, ctxMsg];
}

export function sanitizeResponseMessages(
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

// SECURITY: Identify tools whose outputs originate from untrusted external sources.
// Primary source is ToolDefinition.untrustedOutput (collected by ToolRegistry); fallback covers
// smart-mode call_tool and ext: tools when invoked outside ToolRegistry.
export function isUntrustedExternalTool(
  toolName: string,
  untrustedTools?: ReadonlySet<string>,
): boolean {
  if (untrustedTools?.has(toolName)) return true;
  return toolName === "call_tool" || toolName.startsWith("ext:");
}

// SECURITY: Recompute whether a task has ingested untrusted external data (survives HITL resume).
export function computeInitialRunTainted(
  taskEvents: readonly RunEventRecord[],
  wakeEvent: RunContext["wakeEvent"],
  untrustedTools?: ReadonlySet<string>,
): boolean {
  const fromEvents = taskEvents.some(
    (e) =>
      e.eventType === "inbox.injected" ||
      (e.eventType === "tool.result" &&
        isUntrustedExternalTool(
          String((e.payload as { toolName?: unknown })?.toolName ?? ""),
          untrustedTools,
        )),
  );
  if (fromEvents) return true;
  return (
    wakeEvent != null &&
    wakeEvent.source !== "steering" &&
    wakeEvent.source !== "followup" &&
    wakeEvent.source !== "interaction"
  );
}

export function appendInboxMessages(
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
