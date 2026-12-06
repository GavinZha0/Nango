/**
 * Best-effort peek into the AG-UI POST body for chat dispatch. Pulls
 * the user's latest message + clientMessageId, the threadId, and any
 * trailing `role: "tool"` messages that mark a CONTINUATION turn
 * (frontend / HITL tool result, no new user message).
 *
 * See docs/runner-events.md.
 */

import "server-only";

import { parseSessionFileId } from "@/lib/chat/attachments";
import { extractInterruptResumeTask } from "@/lib/copilot/interrupt-helpers";
import { WORKSPACE_PAGE_CONTEXT_DESCRIPTION } from "@/lib/copilot/shared-state-schema";
import { childLogger } from "@/lib/observability/logger";

const log = childLogger({ component: "extract-run-input" });

/** Real-time page/editor context passed via Copilot shared state. */
export interface PageContextSnapshot {
  activeUrl?: string;
  activeView?: string;
  activeResourceId?: string | null;
  activeResourceData?: Record<string, unknown> | null;
}

/** Fields the runner pulls out of the AG-UI POST body. */
export interface RunInputPeek {
  /** Triggering input for this run, capped at 1000 chars. Latest user
   *  text on a normal turn; first tool-result content on continuation. */
  task: string;
  threadId: string | undefined;
  /** Client-generated `id` of the latest user message — persisted so
   *  history replay emits TEXT_MESSAGE_* with the SAME id the client
   *  already has and the message doesn't duplicate after `/connect`.
   *  `undefined` on continuation runs (no new user message). */
  userMessageId: string | undefined;
  /** Trailing block of `role: "tool"` messages that triggered this
   *  continuation run; empty for normal chat turns. Persisted as
   *  `tool_call_result` events on the new run. */
  triggeringToolResults: ReadonlyArray<{ toolCallId: string; content: string }>;
  /** True when the run resumes a server-side AG-UI interrupt (`body.resume`
   *  or legacy `forwardedProps.command.resume`) with no new user message. */
  isInterruptResume?: boolean;
  /** Read-only snapshot of the user's active editor page context (if present). */
  pageContext?: PageContextSnapshot | null;
  /** Session-file grant IDs (`nango-session-file://<id>`) referenced in user messages. */
  sessionFileIds?: string[];
}

/** Format a page context snapshot into a clean Markdown block for agent prompt injection. */
export function formatPageContextSnapshot(ctx: PageContextSnapshot): string {
  const parts: string[] = [];
  if (ctx.activeView) parts.push(`- **Active View / Panel**: \`${ctx.activeView}\``);
  if (ctx.activeResourceId) parts.push(`- **Active Resource ID**: \`${ctx.activeResourceId}\``);
  if (ctx.activeUrl) parts.push(`- **Active URL**: \`${ctx.activeUrl}\``);
  if (ctx.activeResourceData && Object.keys(ctx.activeResourceData).length > 0) {
    parts.push(`- **Active Resource Content**:\n\`\`\`json\n${JSON.stringify(ctx.activeResourceData, null, 2)}\n\`\`\``);
  }
  return parts.length > 0 ? parts.join("\n") : "(No active resource open in editor)";
}

/** Coerce arbitrary tool-result content into a UI-safe string. */
export function stringifyToolContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Trailing block of `role: "tool"` messages in body order, with
 *  `content` already stringified. Empty if the tail isn't a tool. */
export function extractTrailingToolResults(
  messages: ReadonlyArray<{
    role?: string;
    toolCallId?: unknown;
    content?: unknown;
  }>,
): Array<{ toolCallId: string; content: string }> {
  const out: Array<{ toolCallId: string; content: string }> = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "tool") break;
    const toolCallId = typeof m.toolCallId === "string" ? m.toolCallId : "";
    if (!toolCallId) continue;
    out.unshift({ toolCallId, content: stringifyToolContent(m.content) });
  }
  return out;
}

/** Pull task text + attachment filenames + clientMessageId out of a single user message. */
function readUserMessage(
  m: { id?: unknown; content?: unknown },
): { task: string; userMessageId: string | undefined } | null {
  const idFromBody = typeof m.id === "string" && m.id.length > 0 ? m.id : undefined;
  const c = m.content;
  if (typeof c === "string") {
    return { task: c.slice(0, 1000), userMessageId: idFromBody };
  }
  if (Array.isArray(c)) {
    const textParts: string[] = [];
    const filenames: string[] = [];
    for (const p of c) {
      if (!p || typeof p !== "object" || !("type" in p)) continue;
      const part = p as {
        type?: unknown;
        text?: unknown;
        metadata?: { filename?: unknown };
      };
      if (part.type === "text") {
        const t = String(part.text ?? "");
        if (t) textParts.push(t);
      } else if (
        (part.type === "image" ||
          part.type === "document" ||
          part.type === "audio" ||
          part.type === "video") &&
        typeof part.metadata?.filename === "string" &&
        part.metadata.filename.trim().length > 0
      ) {
        filenames.push(part.metadata.filename.trim());
      }
    }
    const text = textParts.join("\n");
    const attachmentTag =
      filenames.length > 0 ? `[Attached: ${filenames.join(", ")}]` : "";
    const combined =
      text && attachmentTag
        ? `${text}\n\n${attachmentTag}`
        : text || attachmentTag;
    if (combined) return { task: combined.slice(0, 1000), userMessageId: idFromBody };
  }
  return null;
}

/** Collect all `nango-session-file://<id>` references across user messages. */
function extractSessionFileIds(
  messages: ReadonlyArray<{ role?: string; content?: unknown }>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of messages) {
    if (m?.role !== "user" || !Array.isArray(m.content)) continue;
    for (const p of m.content) {
      if (!p || typeof p !== "object") continue;
      const source = (p as { source?: { type?: unknown; value?: unknown } }).source;
      if (source?.type !== "url" || typeof source.value !== "string") continue;
      const id = parseSessionFileId(source.value);
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

/** Parse Nango's workspace page context entry from AG-UI `context: Context[]`. */
function parsePageContextFromAgUiContext(
  contextEntries: unknown,
): PageContextSnapshot | null {
  if (!Array.isArray(contextEntries)) return null;
  for (const entry of contextEntries) {
    if (!entry || typeof entry !== "object") continue;
    const { description, value } = entry as { description?: unknown; value?: unknown };
    if (description !== WORKSPACE_PAGE_CONTEXT_DESCRIPTION) continue;
    let parsed: unknown = value;
    if (typeof value === "string") {
      try {
        parsed = JSON.parse(value);
      } catch {
        return null;
      }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const raw = parsed as Record<string, unknown>;
    return {
      activeUrl: typeof raw.activeUrl === "string" ? raw.activeUrl : undefined,
      activeView: typeof raw.activeView === "string" ? raw.activeView : undefined,
      activeResourceId:
        typeof raw.activeResourceId === "string" || raw.activeResourceId === null
          ? raw.activeResourceId
          : undefined,
      activeResourceData:
        raw.activeResourceData && typeof raw.activeResourceData === "object"
          ? (raw.activeResourceData as Record<string, unknown>)
          : null,
    };
  }
  return null;
}

/** Extract from a pre-parsed body. */
export function extractRunInputFromBody(body: {
  threadId?: unknown;
  state?: unknown;
  context?: unknown;
  resume?: unknown;
  forwardedProps?: unknown;
  messages?: ReadonlyArray<{
    id?: unknown;
    role?: string;
    content?: unknown;
    toolCallId?: unknown;
  }>;
}): RunInputPeek {
  const threadId =
    typeof body.threadId === "string" && body.threadId.length > 0
      ? body.threadId
      : undefined;
  const messages = Array.isArray(body.messages) ? body.messages : [];

  const pageContext = parsePageContextFromAgUiContext(body.context);

  const sessionFileIds = extractSessionFileIds(messages);
  const sessionFilesField =
    sessionFileIds.length > 0 ? { sessionFileIds } : {};

  // Tool-tail = continuation run: trigger is the tool result, not the
  // (stale) last user message.
  const triggeringToolResults = extractTrailingToolResults(messages);
  if (triggeringToolResults.length > 0) {
    const first = triggeringToolResults[0]!;
    return {
      task: first.content.slice(0, 1000),
      threadId,
      userMessageId: undefined,
      triggeringToolResults,
      pageContext,
      ...sessionFilesField,
    };
  }

  // Interrupt resume = continuation run with no new user prompt.
  const resumeTask = extractInterruptResumeTask(body);
  if (resumeTask !== null) {
    return {
      task: resumeTask,
      threadId,
      userMessageId: undefined,
      triggeringToolResults: [],
      isInterruptResume: true,
      pageContext,
      ...sessionFilesField,
    };
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    const parsed = readUserMessage(m);
    if (parsed) {
      return {
        task: parsed.task,
        threadId,
        userMessageId: parsed.userMessageId,
        triggeringToolResults: [],
        pageContext,
        ...sessionFilesField,
      };
    }
  }
  return {
    task: "",
    threadId,
    userMessageId: undefined,
    triggeringToolResults: [],
    pageContext,
    ...sessionFilesField,
  };
}

/**
 * Clone-and-parse the body once. Best-effort: parse failures return
 * empty values so persistence never breaks the chat path.
 */
export async function extractRunInput(request: Request): Promise<RunInputPeek> {
  try {
    const body = (await request.clone().json()) as Parameters<
      typeof extractRunInputFromBody
    >[0];
    return extractRunInputFromBody(body);
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "extractRunInput: failed to parse request body — proceeding with empty task/threadId",
    );
    return {
      task: "",
      threadId: undefined,
      userMessageId: undefined,
      triggeringToolResults: [],
    };
  }
}
