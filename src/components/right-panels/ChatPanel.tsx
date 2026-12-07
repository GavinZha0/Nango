"use client";

import {
  createContext,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import {
  CopilotChat,
  CopilotChatAssistantMessage,
  CopilotChatReasoningMessage,
  CopilotChatUserMessage,
  CopilotChatView,
  type AttachmentsConfig,
  type CopilotChatAssistantMessageProps,
  type CopilotChatReasoningMessageProps,
  type CopilotChatUserMessageProps,
  type CopilotChatViewProps,
  useAgent,
  useCopilotKit,
  useInterrupt,
} from "@/lib/copilot/client";

import { cn } from "@/lib/utils";
import {
  CHAT_ATTACHMENT_ACCEPT,
  DEFAULT_CHAT_ATTACHMENT_LIMITS,
  INLINE_TEXT_ATTACHMENT_THRESHOLD_BYTES,
  classifyChatAttachment,
  formatAttachmentByteLimit,
  resolveChatAttachmentMimeType,
  type ChatAttachmentLimits,
} from "@/lib/chat/attachments";

import { useWorkspaceStore } from "@/store/workspace";
import { ChatComposerInput } from "@/components/right-panels/ChatComposerInput";
import { BackendInterruptCard } from "@/components/copilotkit/BackendInterruptCard";
import { NangoToolCallGroup } from "@/components/copilotkit/NangoToolCallGroup";
import { useElapsedSeconds } from "@/components/copilotkit/use-elapsed-seconds";
import { useRegenerate } from "@/hooks/useRegenerate";
import { useInjectHandoffContext } from "@/hooks/useHandoff";
import { useA2UiOutcomeTap } from "@/hooks/useA2UiOutcomeTap";
import { useGenerativeUIRuntime } from "@copilotkit/react-core/v2/generative-ui/native";
import { registerNangoA2UiFunctions } from "@/lib/generative-ui/functions";
import { useA2uiLiveBridgeStore } from "@/store/a2ui-live-bridge";
import { authClient } from "@/lib/auth/client";
import { classifyError } from "@/lib/copilot/classify-error";
import {
  formatTokenPair,
  formatTokenTooltip,
  mergeTokenUsage,
  summarizeRunUsage,
  type TokenUsageSummary,
} from "@/lib/copilot/token-usage";

/**
 * ChatPanel — v2 CopilotKit chat surface (body only).
 * See docs/chat-flow-audit.md.
 */

// Stable references

/** Stable reference so <CopilotChat> shallow-equality check doesn't bail out. */
const CHAT_LABELS = {
  chatInputPlaceholder: "Message the agent…",
  chatInputToolbarStartTranscribeButtonLabel: "Start voice input",
  chatInputToolbarCancelTranscribeButtonLabel: "Cancel voice input",
  chatInputToolbarFinishTranscribeButtonLabel: "Finish voice input",
  chatInputToolbarAddButtonLabel: "Add attachment or context",
  chatInputToolbarToolsButtonLabel: "Tools",
  chatInputToolbarSendButtonLabel: "Send message",
  chatInputToolbarStopButtonLabel: "Stop generating",
  assistantMessageToolbarCopyCodeLabel: "Copy code",
  assistantMessageToolbarCopyCodeCopiedLabel: "Copied",
  assistantMessageToolbarCopyMessageLabel: "Copy message",
  assistantMessageToolbarThumbsUpLabel: "Good response",
  assistantMessageToolbarThumbsDownLabel: "Bad response",
  assistantMessageToolbarReadAloudLabel: "Read aloud",
  assistantMessageToolbarRegenerateLabel: "Regenerate response",
  userMessageToolbarCopyMessageLabel: "Copy message",
  userMessageToolbarEditMessageLabel: "Edit message",
  chatScrollToBottomLabel: "Scroll to bottom",
  chatConnectingLabel: "Connecting…",
} as const;

/** Per-turn token usage keyed by the turn's originating user message id
 *  (or `"__turn_0__"` when a reply has no preceding user message). */
const EMPTY_TURN_USAGE: ReadonlyMap<string, TokenUsageSummary> = new Map();
const TurnUsageContext = createContext<ReadonlyMap<string, TokenUsageSummary>>(
  EMPTY_TURN_USAGE,
);

function findTurnKey(
  messages: ReadonlyArray<{ id: string; role?: string }>,
  endIdxInclusive: number,
): string {
  for (let i = Math.min(endIdxInclusive, messages.length - 1); i >= 0; i--) {
    if (messages[i]?.role === "user") {
      return messages[i].id;
    }
  }
  return "__turn_0__";
}

let activeAudio: HTMLAudioElement | null = null;
let activeMessageId: string | null = null;

async function readAloud(message: {id?: string; content?: string}): Promise<void> {
  if (activeAudio && activeMessageId === (message.id ?? null)) {
    activeAudio.pause();
    activeAudio = null;
    activeMessageId = null;
    return;
  }

  if (activeAudio) {
    activeAudio.pause();
    activeAudio = null;
    activeMessageId = null;
  }

  const text = typeof message.content === 'string' ? message.content.trim() : '';
  if (!text) return;
  try {
    const res = await fetch('/api/tts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: text.slice(0, 5000) }),
    });

    if (!res.ok) {
      let errorMsg = 'Failed to generate audio';
      try {
        const data = await res.json();
        if (data?.message) {
          errorMsg = data.message;
        }
      } catch {
        // ignore
      }
      throw new Error(errorMsg);
    }

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);

    audio.addEventListener('ended', () => {
      URL.revokeObjectURL(url);
      if (activeAudio === audio) {
        activeAudio = null;
        activeMessageId = null;
      }
    });
    
    activeAudio = audio;
    activeMessageId = message.id ?? null;
    await audio.play();
  } catch (error) {
    activeAudio = null;
    activeMessageId = null;
    console.error('Failed to generate audio:', error);
    toast.error(error instanceof Error ? error.message : 'Failed to generate TTS audio');
  }
}

function CollapsibleUserMessage(props: CopilotChatUserMessageProps): ReactNode {
  const [isExpanded, setIsExpanded] = useState(false);
  const [canCollapse, setCanCollapse] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const checkOverflow = () => {
      if (containerRef.current) {
        const proseEl = containerRef.current.querySelector('[class*="prose"]') as HTMLElement;
        if (proseEl && !isExpanded) {
          // If the intrinsic height (scrollHeight) is greater than the clamped height
          // (clientHeight), the text is overflowing the 3-line limit.
          setCanCollapse(proseEl.scrollHeight > proseEl.clientHeight);
        }
      }
    };

    const timeout = setTimeout(checkOverflow, 50);
    return () => clearTimeout(timeout);
  }, [props.message.content, isExpanded]);

  return (
    <div className="relative group/user-msg flex flex-col w-full">
      <div
        ref={containerRef}
        onClick={() => {
          if (canCollapse) setIsExpanded(!isExpanded);
        }}
        className={cn(
          "transition-all duration-200",
          canCollapse && "cursor-pointer hover:opacity-95",
          !isExpanded && "[&_[class*='prose']]:line-clamp-3 [&_[class*='prose']]:overflow-hidden [&_[class*='prose']]:[-webkit-box-orient:vertical]"
        )}
      >
        <CopilotChatUserMessage {...props} />
      </div>
    </div>
  );
}

// ChatViewShell — chatView slot wrapper

// ── Custom Tool Calls View (Grouped + Pending Approval Guard) ────

const STATIC_TOOL_CALLS_VIEW = {
  group: NangoToolCallGroup,
};

// ── Custom Assistant Message with Turn-End Button Logic ──────────

function ConnectedAssistantMessage(
  props: CopilotChatAssistantMessageProps,
): ReactNode {
  const activeAgentId = useWorkspaceStore((s) => s.activeAgentId);
  const { agent } = useAgent({ agentId: activeAgentId ?? "" });
  const regenerate = useRegenerate(agent);

  const { data: session } = authClient.useSession();
  const userFields = session?.user as { ttsCredentialId?: string | null } | undefined;
  const hasTts = !!userFields?.ttsCredentialId;

  const messages = agent.messages;
  const isRunning = agent.isRunning;
  const index = messages.findIndex((m) => m.id === props.message.id);

  let isEndOfTurn = true;
  if (index !== -1) {
    const remaining = messages.slice(index + 1);
    const nextUserIdx = remaining.findIndex((m) => m.role === "user");

    if (nextUserIdx !== -1) {
      // Historical turn: followed by a subsequent user prompt.
      // Is end-of-turn if no other assistant message exists before that next user prompt.
      const turnSubSlice = remaining.slice(0, nextUserIdx);
      const hasLaterAssistant = turnSubSlice.some((m) => m.role === "assistant");
      isEndOfTurn = !hasLaterAssistant;
    } else {
      // Current active turn: no subsequent user prompt yet.
      // Hide toolbar if agent is actively running or if a later assistant message exists.
      if (isRunning) {
        isEndOfTurn = false;
      } else {
        const hasLaterAssistant = remaining.some((m) => m.role === "assistant");
        isEndOfTurn = !hasLaterAssistant;
      }
    }
  }

  const hasText = Boolean(props.message.content && props.message.content.trim().length > 0);
  const hasToolCalls = Boolean(props.message.toolCalls && props.message.toolCalls.length > 0);
  const forceToolTurnToolbar = !hasText && hasToolCalls && isEndOfTurn && !isRunning;

  const turnUsageMap = useContext(TurnUsageContext);
  const turnKey = index !== -1 ? findTurnKey(messages, index) : "__turn_0__";
  const turnUsage = isEndOfTurn ? turnUsageMap.get(turnKey) : undefined;
  const tokenLabel = formatTokenPair(turnUsage);
  const tokenTooltip = formatTokenTooltip(turnUsage);

  return (
    <CopilotChatAssistantMessage
      {...props}
      toolCallsView={STATIC_TOOL_CALLS_VIEW}
      onRegenerate={isEndOfTurn ? regenerate : undefined}
      onReadAloud={isEndOfTurn && hasTts ? readAloud : undefined}
      additionalToolbarItems={
        tokenLabel ? (
          <span
            data-testid="copilot-token-usage"
            title={tokenTooltip}
            className="ml-auto select-text font-mono text-[11px] tabular-nums text-muted-foreground/80"
          >
            {tokenLabel}
          </span>
        ) : undefined
      }
    >
      {forceToolTurnToolbar
        ? ({ markdownRenderer, toolCallsView, toolbar }) => (
            <div
              data-testid="copilot-assistant-message"
              className="copilotKitMessage copilotKitAssistantMessage"
            >
              <div className="cpk:prose cpk:max-w-full cpk:break-words cpk:dark:prose-invert">
                {markdownRenderer}
              </div>
              {toolCallsView}
              {toolbar}
            </div>
          )
        : undefined}
    </CopilotChatAssistantMessage>
  );
}

// ── Custom Collapsible Reasoning Message with Live Elapsed Seconds ──

/**
 * Custom reasoning message renderer that stays collapsed by default
 * even while streaming thoughts, preventing layout jumps and keeping
 * the response body front-and-center. Displays live elapsed duration
 * during output and total elapsed time on completion.
 */
function CollapsibleReasoningMessage({
  message,
  messages,
  isRunning,
  isLatest: isLatestProp,
  className,
  header: _header,
  contentView: _contentView,
  toggle: _toggle,
  children: _children,
  ...props
}: CopilotChatReasoningMessageProps): ReactNode {
  const isLatest = isLatestProp ?? (messages?.[messages.length - 1]?.id === message.id);
  const isStreaming = !!(isRunning && isLatest);
  const hasContent = !!(message.content && message.content.length > 0);

  // Default collapsed (never force-opened during streaming). User can expand on click.
  const [isOpen, setIsOpen] = useState(false);

  // Track elapsed seconds in real time using the shared timing hook
  const elapsed = useElapsedSeconds(message.id, isStreaming);

  const label = isStreaming
    ? `Thinking · ${elapsed}`
    : elapsed && elapsed !== "0s"
      ? `Thought for ${elapsed}`
      : "Thought";

  const handleToggle = hasContent ? () => setIsOpen((prev) => !prev) : undefined;

  return (
    <div
      className={cn("cpk:my-1", className)}
      data-message-id={message.id}
      {...props}
    >
      <CopilotChatReasoningMessage.Header
        isOpen={isOpen}
        label={label}
        hasContent={hasContent}
        isStreaming={isStreaming}
        onClick={handleToggle}
      />
      <CopilotChatReasoningMessage.Toggle isOpen={isOpen}>
        <CopilotChatReasoningMessage.Content
          isStreaming={isStreaming}
          hasContent={hasContent}
        >
          {message.content}
        </CopilotChatReasoningMessage.Content>
      </CopilotChatReasoningMessage.Toggle>
    </div>
  );
}

/** Top-level static messageView object — zero references changes across turns,
 *  preventing CopilotChatView from unmounting/remounting the entire list and resetting scroll. */
const STATIC_MESSAGE_VIEW = {
  toolCallDisplay: "line" as const,
  userMessage: CollapsibleUserMessage as unknown as typeof CopilotChatUserMessage,
  assistantMessage: ConnectedAssistantMessage as unknown as typeof CopilotChatAssistantMessage,
  reasoningMessage: CollapsibleReasoningMessage as unknown as typeof CopilotChatReasoningMessage,
};

// ChatViewShell — chatView slot wrapper

/** Slot wrapper inside CopilotChat's chatConfig provider. Hooks
 *  that need the live per-thread clone (regenerate, handoff
 *  injection) live here so `useAgent` resolves the same agent
 *  instance the chat UI is subscribed to. */
function ChatViewShell(slotProps: CopilotChatViewProps): ReactNode {
  const activeAgentId = useWorkspaceStore((s) => s.activeAgentId);
  // Defensive: if the active agent vanishes mid-unmount, fall back to the
  // default view rather than calling useAgent with an invalid id.
  if (!activeAgentId) return <CopilotChatView {...slotProps} />;
  return <ChatViewShellBody agentId={activeAgentId} slotProps={slotProps} />;
}

function ChatViewShellBody({
  agentId,
  slotProps,
}: {
  agentId: string;
  slotProps: CopilotChatViewProps;
}): ReactNode {
  // useAgent here picks up chatConfig.threadId via fallback — same clone
  // the CopilotChat UI is rendering, regardless of the outer threadId prop.
  const { agent, isReady } = useAgent({ agentId });
  const isBackendAgent = useWorkspaceStore((s) => s.activeAgentSource === "backend");
  const runtimeThreadId = useWorkspaceStore((s) => s.runtimeThreadId);
  const generativeUiRuntime = useGenerativeUIRuntime();

  // QUIRK: both useInterrupt and useA2UiOutcomeTap live inside ChatViewShellBody
  // (not RightPanel) so they subscribe to the live per-thread clone rather than
  // the provider-level template agent.
  useInterrupt({
    agentId,
    enabled: () => isBackendAgent,
    render: (props) => <BackendInterruptCard {...props} />,
  });
  useA2UiOutcomeTap(agent);

  // Mount Nango local A2UI functions onto the live CopilotKit dispatcher.
  useEffect(() => {
    if (!generativeUiRuntime) return;
    return registerNangoA2UiFunctions(generativeUiRuntime.dispatcher);
  }, [generativeUiRuntime]);

  // Publish the active runtime to `/outcomes` so interactive A2UI surfaces
  // in the center panel can forward events and form inputs to this chat.
  useEffect(() => {
    if (!generativeUiRuntime) return;
    const activeThreadId = runtimeThreadId ?? agent?.threadId ?? null;
    useA2uiLiveBridgeStore.getState().setBridge({
      agentId,
      threadId: activeThreadId,
      runtime: generativeUiRuntime,
    });
    return () => {
      useA2uiLiveBridgeStore.getState().clearIfRuntime(generativeUiRuntime);
    };
  }, [generativeUiRuntime, agentId, runtimeThreadId, agent?.threadId]);

  // Drain pending handoff context as the first user message once the real
  // runtime-synced agent is ready (avoids dispatching onto the provisional stub).
  useInjectHandoffContext(agent, isReady);

  // Auto-focus input when chatbot input moves to bottom after first message
  const hasFocusedFirstMsgRef = useRef(false);
  useEffect(() => {
    if (agent.messages.length === 0) {
      hasFocusedFirstMsgRef.current = false;
      return;
    }
    if (agent.messages.length > 0 && !hasFocusedFirstMsgRef.current) {
      hasFocusedFirstMsgRef.current = true;
      const timer = setTimeout(() => {
        // SECURITY / CONTRACT: Restrict query strictly to the right chat panel
        // so global textarea elements in main workspace panels (editor, verification, eval)
        // are never focused accidentally.
        const chatRoot =
          document.querySelector('[data-slot="chat-panel-body"]') ||
          document.querySelector('[data-testid="right-chat-panel"]');
        const textarea = chatRoot?.querySelector(
          ".copilotKitInput textarea, .copilotKitChat textarea, textarea, input"
        ) as HTMLTextAreaElement | HTMLInputElement | null;
        if (textarea) {
          textarea.focus();
        }
      }, 100);
      return () => clearTimeout(timer);
    }
  }, [agent.messages.length]);

  // Per-turn token usage collected from live & `/connect` replayed `RUN_FINISHED` events.
  // `ChatViewShellBody` remounts on `key={agentId:chatEpoch}` so state starts clean per agent/chat.
  const turnRunsRef = useRef<Map<string, Map<string, TokenUsageSummary>>>(new Map());
  const [turnUsageMap, setTurnUsageMap] = useState<ReadonlyMap<string, TokenUsageSummary>>(
    EMPTY_TURN_USAGE,
  );

  // Subscribe to agent run errors & token usage: toast for system infrastructure errors,
  // in-chat role: "activity" error_card for session/model errors, and per-turn token totals
  // from `RUN_FINISHED.usage` (covers both live runs and `/connect` history replay).
  const { copilotkit } = useCopilotKit();
  useEffect(() => {
    if (!agent) return;
    turnRunsRef.current = new Map();

    const handleError = (rawErr: unknown) => {
      const classified = classifyError(rawErr);
      if (classified.scope === "system") {
        toast.error(classified.message);
        return;
      }

      // Session / model error -> inject activity message into chat stream.
      // Deduplicate if the last message is already an error_card.
      const msgs = agent.messages;
      const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
      if (
        lastMsg &&
        lastMsg.role === "activity" &&
        (lastMsg as { activityType?: string }).activityType === "error_card"
      ) {
        return;
      }

      const errorPayload: Record<string, unknown> =
        typeof rawErr === "object" && rawErr !== null
          ? (rawErr as Record<string, unknown>)
          : { message: classified.rawMessage };

      agent.addMessage({
        id: `err-${Date.now()}`,
        role: "activity",
        activityType: "error_card",
        content: {
          message: classified.message,
          error: errorPayload,
        },
      } as unknown as Parameters<typeof agent.addMessage>[0]);
    };

    const sub = copilotkit.subscribeToAgentWithOptions(
      agent,
      {
        onRunFailed: ({ error }) => handleError(error),
        onRunErrorEvent: ({ event: errEvent }) => handleError(errEvent),
      },
      {},
    );

    // Subscribe directly on the AG-UI agent for `onRunFinishedEvent` (not in
    // `subscribeToAgentWithOptions`'s allowlist) so live runs and `/connect`
    // history replays both populate per-turn token usage.
    const usageSub = agent.subscribe({
      onMessagesChanged: ({ messages }) => {
        if (messages.length === 0 && turnRunsRef.current.size > 0) {
          turnRunsRef.current = new Map();
          setTurnUsageMap(EMPTY_TURN_USAGE);
        }
      },
      onRunStartedEvent: ({ messages }) => {
        // On Regenerate, history is truncated so the trailing message is the
        // retried user prompt; drop its prior run usage before the new run lands.
        // Frontend-tool continuation runs start after a `tool` message, so their
        // preceding Run 1 usage is preserved and summed with Run 2.
        const tail = messages.length > 0 ? messages[messages.length - 1] : undefined;
        if (tail?.role === "user" && turnRunsRef.current.has(tail.id)) {
          turnRunsRef.current.delete(tail.id);
          setTurnUsageMap((prev) => {
            if (!prev.has(tail.id)) return prev;
            const next = new Map(prev);
            next.delete(tail.id);
            return next;
          });
        }
      },
      onRunFinishedEvent: ({ event, messages }) => {
        const parsed = summarizeRunUsage(event.usage);
        if (!parsed) return;
        const turnKey = findTurnKey(messages, messages.length - 1);
        let byRun = turnRunsRef.current.get(turnKey);
        if (!byRun) {
          byRun = new Map();
          turnRunsRef.current.set(turnKey, byRun);
        }
        const runKey = event.runId || `${turnKey}:${byRun.size}`;
        byRun.set(runKey, parsed);
        const merged = mergeTokenUsage([...byRun.values()]);
        if (!merged) return;
        setTurnUsageMap((prev) => {
          const next = new Map(prev);
          next.set(turnKey, merged);
          return next;
        });
      },
    });

    return () => {
      sub.unsubscribe();
      usageSub.unsubscribe();
    };
  }, [agent, copilotkit]);

  // NOTE: only augment messageView using the static top-level reference.
  // Do NOT override slotProps.messages / onSubmitMessage / isRunning —
  // those are CopilotChat-managed state.
  return (
    <TurnUsageContext.Provider value={turnUsageMap}>
      <CopilotChatView {...slotProps} messageView={STATIC_MESSAGE_VIEW} />
    </TurnUsageContext.Provider>
  );
}

const DISABLED_ATTACHMENTS: AttachmentsConfig = { enabled: false };

function readFileAsBase64Local(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      if (commaIdx === -1) {
        reject(new Error(`Failed to read "${file.name}".`));
        return;
      }
      resolve(result.slice(commaIdx + 1));
    };
    reader.onerror = () => reject(new Error(`Failed to read "${file.name}".`));
    reader.readAsDataURL(file);
  });
}

// MemoChat

/** Memoised chat surface. Isolates <CopilotChat> from panel chrome re-renders. */
const MemoChat = memo(function MemoChat({
  agentId,
  threadId,
  attachmentsEnabled,
  attachmentLimits,
}: {
  agentId: string;
  threadId: string | undefined;
  attachmentsEnabled: boolean;
  attachmentLimits: ChatAttachmentLimits;
}) {
  const attachmentsConfig = useMemo<AttachmentsConfig>(() => {
    if (!attachmentsEnabled) return DISABLED_ATTACHMENTS;
    return {
      enabled: true,
      accept: CHAT_ATTACHMENT_ACCEPT,
      maxSize: Math.max(
        attachmentLimits.imageMaxBytes,
        attachmentLimits.textMaxBytes,
        attachmentLimits.sessionFileMaxBytes,
      ),
      onUpload: async (file: File) => {
        const kind = classifyChatAttachment(file.name, file.type);
        if (!kind) {
          throw new Error(
            `Unsupported file "${file.name}". Supported: images (PNG, JPG, WebP, GIF), text/code files, and PDF/Office documents.`,
          );
        }

        if (kind === "image") {
          if (file.size > attachmentLimits.imageMaxBytes) {
            throw new Error(
              `"${file.name}" exceeds the ${formatAttachmentByteLimit(attachmentLimits.imageMaxBytes)} image limit.`,
            );
          }
          const value = await readFileAsBase64Local(file);
          const mimeType = resolveChatAttachmentMimeType(file.name, file.type, kind);
          return {
            type: "data",
            value,
            mimeType,
            metadata: { filename: file.name, attachmentKind: kind },
          };
        }

        // Small plain-text files stay inline for 1-turn speed; large text files
        // and PDF/Office documents go through dual-mode session file grants.
        const inlineLimit = Math.min(
          INLINE_TEXT_ATTACHMENT_THRESHOLD_BYTES,
          attachmentLimits.textMaxBytes,
        );
        if (kind === "text" && file.size <= inlineLimit) {
          const bytes = new Uint8Array(await file.arrayBuffer());
          if (bytes.includes(0)) {
            throw new Error(`"${file.name}" is not a valid UTF-8 text file.`);
          }
          try {
            new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          } catch {
            throw new Error(`"${file.name}" is not a valid UTF-8 text file.`);
          }
          const value = await readFileAsBase64Local(file);
          const mimeType = resolveChatAttachmentMimeType(file.name, file.type, kind);
          return {
            type: "data",
            value,
            mimeType,
            metadata: { filename: file.name, attachmentKind: kind },
          };
        }

        if (file.size > attachmentLimits.sessionFileMaxBytes) {
          throw new Error(
            `"${file.name}" exceeds the ${formatAttachmentByteLimit(attachmentLimits.sessionFileMaxBytes)} file limit.`,
          );
        }

        const desktopBridge =
          typeof window !== "undefined"
            ? (
                window as {
                  nangoDesktop?: {
                    getPathForFile?: (target: File) => string | null;
                  };
                }
              ).nangoDesktop
            : undefined;
        const localPath = desktopBridge?.getPathForFile?.(file) ?? null;

        let res: Response;
        if (localPath) {
          res = await fetch("/api/chat/session-files/link", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: localPath, mimeType: file.type }),
          });
        } else {
          const formData = new FormData();
          formData.append("file", file);
          res = await fetch("/api/chat/session-files/upload", {
            method: "POST",
            body: formData,
          });
        }

        if (!res.ok) {
          let errMsg = `Failed to attach "${file.name}".`;
          try {
            const errJson = (await res.json()) as { message?: string };
            if (errJson?.message) errMsg = errJson.message;
          } catch {
            // Keep generic message
          }
          throw new Error(errMsg);
        }

        const linked = (await res.json()) as {
          id: string;
          url: string;
          filename: string;
          mimeType: string;
          kind: "text" | "document";
          source: "desktop-link" | "web-upload";
        };
        return {
          type: "url",
          value: linked.url,
          mimeType: linked.mimeType,
          metadata: {
            filename: linked.filename,
            attachmentKind: linked.kind,
            sessionFileId: linked.id,
            source: linked.source,
          },
        };
      },
      onUploadFailed: ({ message }) => {
        toast.error(message);
      },
    };
  }, [attachmentsEnabled, attachmentLimits]);

  return (
    <CopilotChat
      agentId={agentId}
      threadId={threadId}
      labels={CHAT_LABELS}
      chatView={ChatViewShell}
      input={ChatComposerInput}
      attachments={attachmentsConfig}
    />
  );
});

// ChatPanelBody

/** Chat body for the right-panel tab. Returns null when no agent
 *  is active. Only `explicitThreadId` flows into <CopilotChat>;
 *  fresh-chat mode keeps it null so CopilotKit mints a fresh ABC. */
export function ChatPanelBody(): ReactNode {
  const activeAgentId = useWorkspaceStore((s) => s.activeAgentId);
  const activeAgentSource = useWorkspaceStore((s) => s.activeAgentSource);
  const explicitThreadId = useWorkspaceStore((s) => s.explicitThreadId);
  const [attachmentLimits, setAttachmentLimits] =
    useState<ChatAttachmentLimits>(DEFAULT_CHAT_ATTACHMENT_LIMITS);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/config/chat")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: Partial<ChatAttachmentLimits> | null) => {
        if (
          !cancelled &&
          data &&
          typeof data.imageMaxBytes === "number" &&
          typeof data.textMaxBytes === "number"
        ) {
          setAttachmentLimits({
            imageMaxBytes: data.imageMaxBytes,
            textMaxBytes: data.textMaxBytes,
            sessionFileMaxBytes:
              typeof data.sessionFileMaxBytes === "number"
                ? data.sessionFileMaxBytes
                : DEFAULT_CHAT_ATTACHMENT_LIMITS.sessionFileMaxBytes,
            maxAttachmentsPerMessage:
              typeof data.maxAttachmentsPerMessage === "number"
                ? data.maxAttachmentsPerMessage
                : DEFAULT_CHAT_ATTACHMENT_LIMITS.maxAttachmentsPerMessage,
          });
        }
      })
      .catch(() => {
        // Keep code defaults on transient fetch failure.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !navigator.mediaDevices?.getUserMedia) return;

    const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);

    navigator.mediaDevices.getUserMedia = async function (constraints) {
      try {
        return await originalGetUserMedia(constraints);
      } catch (err) {
        if (constraints?.audio) {
          let friendlyMsg = "Failed to access microphone.";
          if (err instanceof Error) {
            if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
              friendlyMsg = "No microphone device found on your system.";
            } else if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
              friendlyMsg = "Microphone permission was denied by the browser.";
            } else if (err.name === "NotReadableError" || err.name === "TrackStartError") {
              friendlyMsg = "Microphone is already in use by another application.";
            } else if (err.message) {
              friendlyMsg = err.message;
            }
          }

          toast.error(friendlyMsg);
        }
        throw err;
      }
    };

    return () => {
      navigator.mediaDevices.getUserMedia = originalGetUserMedia;
    };
  }, []);

  if (!activeAgentId) return null;

  return (
    <div className="h-full" data-slot="chat-panel-body">
      <ChatPanelInner
        agentId={activeAgentId}
        threadId={explicitThreadId ?? undefined}
        attachmentsEnabled={activeAgentSource === "builtin"}
        attachmentLimits={attachmentLimits}
      />
    </div>
  );
}

/**
 * Inner component inside CopilotKitProvider. Hooks that need the
 * per-thread clone live inside ChatViewShell (chatView slot of
 * <CopilotChat>); this layer is only here to own the remount key.
 */
function ChatPanelInner({
  agentId,
  threadId,
  attachmentsEnabled,
  attachmentLimits,
}: {
  agentId: string;
  threadId: string | undefined;
  attachmentsEnabled: boolean;
  attachmentLimits: ChatAttachmentLimits;
}): ReactNode {
  // `key={agentId:chatEpoch}` forces a remount on agent switch
  // OR `startFreshChat` so CopilotKit mints a fresh internal ABC
  // (otherwise its useMemo caches the first one). See
  // docs/threadid-lifecycle.md.
  const chatEpoch = useWorkspaceStore((s) => s.chatEpoch);
  return (
    <MemoChat
      key={`${agentId}:${chatEpoch}`}
      agentId={agentId}
      threadId={threadId}
      attachmentsEnabled={attachmentsEnabled}
      attachmentLimits={attachmentLimits}
    />
  );
}
