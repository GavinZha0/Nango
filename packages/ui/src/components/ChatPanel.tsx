import { useMemo, useState } from "react";
import type {
  AgentDefinition,
  ApprovalMode,
  DiscoveredExternalAgent,
  ExternalEndpointConfig,
  MessageAttachment,
  SessionRecord,
  TaskStrategy,
} from "@nango/shared";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronDown,
  Copy,
  History,
  LayoutGrid,
  Loader2,
  Plus,
  RotateCcw,
} from "lucide-react";
import type { ChatItem, InteractionDecisionPayload } from "../hooks/useNangoChat";
import { api, getBlobRawUrl } from "../lib/api";
import { useCanvasStore } from "../store/canvas";
import { useWorkbenchStore } from "../store/workbench";
import { CanvasRefCard } from "./canvas/CanvasRefCard";
import { SuggestionChips } from "./chat/SuggestionChips";
import {
  CollapsibleUserMessage,
  Confirmation,
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
  Message,
  MessageActions,
  MessageContent,
  MessageResponse,
  PromptInput,
  Reasoning,
  ToolCallGroup,
  type ChatAttachment,
  type ToolCallEntry,
} from "./ai-elements";
import { AgentSelector } from "./chat/AgentSelector";
import { ChatHistoryView } from "./chat/ChatHistoryView";

interface ChatPanelProps {
  width: number;
  connected: boolean;
  agents: AgentDefinition[];
  externalAgents?: DiscoveredExternalAgent[];
  externalEndpoints?: ExternalEndpointConfig[];
  sessions: SessionRecord[];
  sessionId: string | null;
  activeAgentId: string;
  running: boolean;
  canStop: boolean;
  items: ChatItem[];
  onSend: (
    text: string,
    strategy?: TaskStrategy,
    approvalMode?: ApprovalMode,
    workingDir?: string | null,
    attachments?: MessageAttachment[],
    answersInteractionId?: string,
  ) => Promise<boolean>;
  onStop: () => void;
  onRetryTask?: (taskId: string) => void;
  onResolveInteraction: (interactionId: string, decision: InteractionDecisionPayload) => void;
  onSelectAgent: (agentId: string) => void;
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  onRefreshSessions: (agentId?: string) => Promise<void>;
  onUpdateSession: (
    id: string,
    patch: { title?: string | null; pinned?: boolean },
  ) => Promise<void>;
  onDeleteSession: (id: string) => Promise<void>;
}

type CanvasRefItem = Extract<ChatItem, { kind: "canvas_ref" }>;

const CANVAS_RENDER_TOOLS: ReadonlySet<string> = new Set([
  "render_markdown",
  "render_code",
  "render_html",
  "edit_html",
  "render_table",
  "render_image",
  "render_chart",
  "render_slides",
  "edit_slides",
  "render_report",
  "render_a2ui",
]);

type RenderBlock =
  | { kind: "item"; item: Exclude<ChatItem, { kind: "tool" }> }
  | { kind: "tool_group"; key: string; items: ToolCallEntry[] };

function groupConsecutiveTools(items: readonly ChatItem[]): RenderBlock[] {
  const canvasByCallId = new Map<string, CanvasRefItem>();
  for (const item of items) {
    if (item.kind === "canvas_ref" && item.toolCallId) {
      canvasByCallId.set(item.toolCallId, item);
    }
  }

  const consumedCanvasIds = new Set<string>();
  const blocks: RenderBlock[] = [];
  for (const item of items) {
    if (item.kind === "tool") {
      const mergedRef =
        item.ok !== false && CANVAS_RENDER_TOOLS.has(item.toolName)
          ? canvasByCallId.get(item.toolCallId)
          : undefined;
      if (mergedRef) {
        consumedCanvasIds.add(mergedRef.id);
        blocks.push({ kind: "item", item: mergedRef });
        continue;
      }

      const entry: ToolCallEntry = {
        id: item.id,
        name: item.toolName,
        state: item.result === undefined ? "running" : item.ok === false ? "error" : "completed",
        input: item.args,
        output: item.result,
        blobRef: item.blobRef,
        durationMs: item.durationMs,
      };
      const last = blocks[blocks.length - 1];
      if (last && last.kind === "tool_group") {
        last.items.push(entry);
      } else {
        blocks.push({ kind: "tool_group", key: item.id, items: [entry] });
      }
    } else if (item.kind === "canvas_ref" && consumedCanvasIds.has(item.id)) {
      continue;
    } else {
      blocks.push({ kind: "item", item });
    }
  }
  return blocks;
}

type ErrorChatItem = Extract<ChatItem, { kind: "error" }>;

function ChatErrorCard({
  item,
  running,
  onRetryTask,
}: {
  item: ErrorChatItem;
  running: boolean;
  onRetryTask?: (taskId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const detailText = item.details ?? item.text;

  function handleCopy() {
    void navigator.clipboard?.writeText(detailText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="w-full max-w-[92%] overflow-hidden rounded-lg border border-border/70 bg-card/80 text-xs text-foreground">
      <div className="flex w-full items-center gap-1.5 px-3 py-1.5 transition hover:bg-accent/50">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-destructive" />
          <span className="truncate">{item.title ?? (item.text || "Run Error")}</span>
          {item.statusCode !== undefined && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              HTTP {item.statusCode}
            </span>
          )}
        </button>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopy}
            title="Copy"
            aria-label="Copy"
            className="flex items-center rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
          </button>
          {item.taskId && onRetryTask && !running && (
            <button
              type="button"
              onClick={() => onRetryTask(item.taskId!)}
              className="flex items-center gap-1 rounded border border-border px-2 py-0.5 text-[11px] font-medium text-foreground transition hover:bg-accent"
            >
              <RotateCcw className="h-3 w-3" /> Retry
            </button>
          )}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-label={expanded ? "Collapse" : "Expand"}
            className="flex items-center text-muted-foreground hover:text-foreground"
          >
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform ${expanded ? "rotate-180" : ""}`}
            />
          </button>
        </div>
      </div>

      {expanded && detailText && (
        <div className="border-t border-border bg-background/50 p-3">
          <pre className="max-h-48 overflow-auto rounded border border-border/60 bg-background p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-foreground/90">
            {detailText}
          </pre>
        </div>
      )}
    </div>
  );
}

export function ChatPanel({
  width,
  connected,
  agents,
  externalAgents = [],
  externalEndpoints = [],
  sessions,
  sessionId,
  activeAgentId,
  running,
  canStop,
  items,
  onSend,
  onStop,
  onRetryTask,
  onResolveInteraction,
  onSelectAgent,
  onSelectSession,
  onNewSession,
  onRefreshSessions,
  onUpdateSession,
  onDeleteSession,
}: ChatPanelProps) {
  const [input, setInput] = useState("");
  const [view, setView] = useState<"chat" | "history">("chat");
  const [strategyOverride, setStrategyOverride] = useState<TaskStrategy | null>(null);
  const [approvalOverride, setApprovalOverride] = useState<ApprovalMode | null>(null);
  const [workingDirOverrides, setWorkingDirOverrides] = useState<Record<string, string | null>>({});
  const [uploadError, setUploadError] = useState<string | null>(null);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === sessionId),
    [sessions, sessionId],
  );
  const activeAgent = useMemo(
    () => agents.find((a) => a.id === activeAgentId),
    [agents, activeAgentId],
  );
  const activeExternalAgent = useMemo(
    () => externalAgents.find((a) => a.key === activeAgentId),
    [externalAgents, activeAgentId],
  );
  const defaultWorkingDir = useMemo(() => {
    if (!activeExternalAgent) return null;
    return (
      externalEndpoints.find((e) => e.id === activeExternalAgent.endpointId)?.workingDir ?? null
    );
  }, [activeExternalAgent, externalEndpoints]);
  const workingDirKey = sessionId ?? "draft";
  const workingDir =
    workingDirKey in workingDirOverrides
      ? (workingDirOverrides[workingDirKey] ?? null)
      : (activeSession?.workingDir ?? null);
  const isExternalAgent = activeAgentId.startsWith("ext:");
  const defaultStrategy: TaskStrategy = activeAgent?.strategy ?? "react";
  const defaultApprovalMode: ApprovalMode = activeAgent?.approvalMode ?? "auto";
  const strategy = strategyOverride ?? defaultStrategy;
  const approvalMode = approvalOverride ?? defaultApprovalMode;

  const renderBlocks = useMemo(() => groupConsecutiveTools(items), [items]);

  const canvasCount = useCanvasStore((s) => s.items.length);
  const activeSection = useWorkbenchStore((s) => s.activeSection);
  const setSection = useWorkbenchStore((s) => s.setSection);
  const navigate = useWorkbenchStore((s) => s.navigate);

  const lastAssistantId = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it && it.kind === "message" && it.role === "assistant") return it.id;
    }
    return null;
  }, [items]);

  const lastUserPrompt = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it && it.kind === "message" && it.role === "user") return it.text;
    }
    return null;
  }, [items]);

  async function handleSubmit(attachments: ChatAttachment[]) {
    const trimmed = input.trim();
    if (!trimmed && attachments.length === 0) return;
    setUploadError(null);
    const textAttachments = attachments.filter((a) => a.kind === "text");
    const imageAttachments = attachments.filter((a) => a.kind === "image");
    const attachBlocks = textAttachments
      .map((a) => `<attachment name="${a.name}">\n${a.content}\n</attachment>`)
      .join("\n\n");
    const fullText = [attachBlocks, trimmed].filter(Boolean).join("\n\n");
    let uploaded: MessageAttachment[] | undefined;
    if (imageAttachments.length > 0) {
      try {
        uploaded = await Promise.all(
          imageAttachments.map(async (img) => {
            try {
              const { attachment } = await api.uploadImageBlob(img.file);
              return attachment;
            } finally {
              URL.revokeObjectURL(img.previewUrl);
            }
          }),
        );
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : "Failed to upload image");
        return;
      }
    }
    const pendingAnswerCard =
      !uploaded && trimmed
        ? items.find(
            (it) =>
              it.kind === "interaction" &&
              !it.resolved &&
              (it.interactionKind === "choice" || it.interactionKind === "question"),
          )
        : undefined;
    const answersInteractionId =
      pendingAnswerCard && pendingAnswerCard.kind === "interaction"
        ? pendingAnswerCard.interactionId
        : undefined;

    const accepted = await onSend(
      fullText,
      strategyOverride ?? undefined,
      approvalOverride ?? undefined,
      workingDir,
      uploaded,
      answersInteractionId,
    );
    if (accepted === false) return;
    if (!sessionId && "draft" in workingDirOverrides) {
      setWorkingDirOverrides((prev) => {
        const next = { ...prev };
        delete next.draft;
        return next;
      });
    }
    setInput("");
  }

  function handleRegenerate() {
    if (running || !lastUserPrompt) return;
    void onSend(
      lastUserPrompt,
      strategyOverride ?? undefined,
      approvalOverride ?? undefined,
      workingDir,
    );
  }

  function handleToggleHistory() {
    if (view === "history") {
      setView("chat");
    } else {
      setView("history");
      void onRefreshSessions(activeAgentId);
    }
  }

  // Trigger auto-scroll on new items or streaming delta updates.
  const lastItem = items[items.length - 1];
  const lastTextLen =
    lastItem && (lastItem.kind === "message" || lastItem.kind === "reasoning")
      ? lastItem.text.length
      : 0;
  const scrollKey = items.length * 100_000 + lastTextLen;
  const activeAgentName = activeAgent?.name ?? activeExternalAgent?.name ?? activeAgentId;
  const activeAgentDesc =
    activeAgent?.description?.trim() || activeExternalAgent?.description?.trim();
  const isWaitingForOutput =
    running &&
    (!lastItem ||
      (lastItem.kind !== "message" && lastItem.kind !== "reasoning") ||
      (lastItem.kind === "message" && lastItem.role === "user"));

  return (
    <aside
      style={{ width }}
      className="flex flex-shrink-0 flex-col border-l border-border bg-panel"
    >
      {/* Minimal Top Bar: Agent Selector + History Toggle + New */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          {view === "history" ? (
            <button
              type="button"
              onClick={() => setView("chat")}
              className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-foreground hover:bg-accent"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>History</span>
            </button>
          ) : (
            <AgentSelector
              agents={agents}
              externalAgents={externalAgents}
              activeAgentId={activeAgentId}
              onSelect={(agentId) => {
                setStrategyOverride(null);
                setApprovalOverride(null);
                onSelectAgent(agentId);
              }}
            />
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {canvasCount > 0 && (
            <button
              type="button"
              onClick={() => (activeSection === "canvas" ? navigate("/") : setSection("canvas"))}
              title={activeSection === "canvas" ? "Close Canvas" : "Open Canvas"}
              aria-label="Open Canvas"
              className={`flex h-7 items-center gap-1 rounded-md px-2 text-xs transition ${
                activeSection === "canvas"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              <span className="font-mono text-[10px] tabular-nums">{canvasCount}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setView("chat");
              onNewSession();
            }}
            title="New chat"
            className="flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>New</span>
          </button>
          <button
            type="button"
            onClick={handleToggleHistory}
            title={view === "history" ? "Back to chat" : "Chat history"}
            aria-label="Chat history"
            className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
              view === "history"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            <History className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {view === "history" ? (
        <ChatHistoryView
          sessions={sessions}
          activeSessionId={sessionId}
          activeAgentId={activeAgentId}
          activeAgentName={activeAgentName}
          agents={agents}
          externalAgents={externalAgents}
          onRefreshSessions={onRefreshSessions}
          onSelectSession={(id) => {
            onSelectSession(id);
            setView("chat");
          }}
          onUpdateSession={onUpdateSession}
          onDeleteSession={onDeleteSession}
        />
      ) : (
        <>
          <Conversation>
            {items.length === 0 ? (
              <ConversationEmptyState
                icon={
                  <img src="/logo.png" alt="Nango" className="h-10 w-10 rounded-full opacity-85" />
                }
                title={`Ask ${activeAgentName} anything.`}
                description={
                  activeAgentDesc ||
                  "Messages sent while running automatically steer the next step."
                }
              />
            ) : (
              <ConversationContent autoScrollKey={scrollKey}>
                {renderBlocks.map((block) => {
                  if (block.kind === "tool_group") {
                    return <ToolCallGroup key={block.key} items={block.items} />;
                  }
                  const item = block.item;
                  if (item.kind === "reasoning") {
                    return (
                      <Reasoning
                        key={item.id}
                        isStreaming={item.streaming}
                        startedAt={item.startedAt}
                        durationMs={item.durationMs}
                      >
                        {item.text}
                      </Reasoning>
                    );
                  }
                  if (item.kind === "message") {
                    return (
                      <Message key={item.id} from={item.role}>
                        <MessageContent from={item.role}>
                          {item.role === "assistant" ? (
                            <MessageResponse isStreaming={item.streaming}>
                              {item.text}
                            </MessageResponse>
                          ) : (
                            <div className="space-y-2">
                              {item.attachments && item.attachments.length > 0 && (
                                <div className="flex flex-wrap gap-1.5">
                                  {item.attachments.map((att) => {
                                    const url = getBlobRawUrl(att.blobPath, att.mimeType);
                                    return (
                                      <a
                                        key={att.blobPath}
                                        href={url}
                                        target="_blank"
                                        rel="noreferrer"
                                        title={att.name}
                                      >
                                        <img
                                          src={url}
                                          alt={att.name}
                                          className="max-h-28 max-w-40 rounded-lg border border-border/60 object-cover"
                                        />
                                      </a>
                                    );
                                  })}
                                </div>
                              )}
                              {item.text && <CollapsibleUserMessage text={item.text} />}
                            </div>
                          )}
                        </MessageContent>
                        {item.role === "assistant" && !item.streaming && item.text && (
                          <MessageActions
                            text={item.text}
                            usage={item.usage}
                            onRegenerate={
                              !running && item.id === lastAssistantId && lastUserPrompt
                                ? handleRegenerate
                                : undefined
                            }
                          />
                        )}
                        {item.role === "assistant" &&
                          !running &&
                          item.id === lastAssistantId &&
                          item.suggestions &&
                          item.suggestions.options.length > 0 && (
                            <SuggestionChips
                              options={item.suggestions.options}
                              multiple={item.suggestions.multiple}
                              onSelect={(text) => {
                                void onSend(
                                  text,
                                  strategyOverride ?? undefined,
                                  approvalOverride ?? undefined,
                                  workingDir,
                                );
                              }}
                            />
                          )}
                      </Message>
                    );
                  }
                  if (item.kind === "canvas_ref") {
                    return (
                      <CanvasRefCard
                        key={item.id}
                        itemId={item.itemId}
                        title={item.title}
                        revision={item.revision}
                        blockKinds={item.blockKinds}
                        summary={item.summary}
                      />
                    );
                  }
                  if (item.kind === "interaction") {
                    return (
                      <Confirmation
                        key={item.id}
                        title={item.title}
                        kind={item.interactionKind}
                        payload={item.payload}
                        resolved={item.resolved}
                        answeredBy={item.answeredBy}
                        onResolve={(decision) => onResolveInteraction(item.interactionId, decision)}
                      />
                    );
                  }
                  if (item.kind === "error") {
                    return (
                      <ChatErrorCard
                        key={item.id}
                        item={item}
                        running={running}
                        onRetryTask={onRetryTask}
                      />
                    );
                  }
                  return (
                    <div key={item.id} className="text-center text-[11px] text-muted-foreground">
                      {item.text}
                    </div>
                  );
                })}
                {isWaitingForOutput && (
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Thinking…</span>
                  </div>
                )}
              </ConversationContent>
            )}
            <ConversationScrollButton />
          </Conversation>

          {uploadError && (
            <div className="mx-3 mb-1 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
              {uploadError}
            </div>
          )}

          <PromptInput
            value={input}
            onChange={setInput}
            onSubmit={(atts) => {
              void handleSubmit(atts);
            }}
            onStop={onStop}
            strategy={strategy}
            onStrategyChange={(next) => setStrategyOverride(next === defaultStrategy ? null : next)}
            hideStrategy={isExternalAgent}
            approvalMode={approvalMode}
            defaultApprovalMode={defaultApprovalMode}
            onApprovalModeChange={(next) =>
              setApprovalOverride(next === defaultApprovalMode ? null : next)
            }
            workingDir={workingDir}
            defaultWorkingDir={defaultWorkingDir}
            onWorkingDirChange={(dir) => {
              setWorkingDirOverrides((prev) => ({ ...prev, [workingDirKey]: dir }));
            }}
            disabled={!connected}
            running={running}
            canStop={canStop}
            placeholder={running ? "Steer active run…" : `Message ${activeAgentName}…`}
          />
        </>
      )}
    </aside>
  );
}
