import { useMemo, useState } from "react";
import type {
  AgentDefinition,
  ApprovalMode,
  DiscoveredExternalAgent,
  ExternalEndpointConfig,
  SessionRecord,
  TaskStrategy,
} from "@nango/shared";
import { AlertCircle, ArrowLeft, History, Loader2, Plus, RotateCcw } from "lucide-react";
import type { ChatItem, InteractionDecisionPayload } from "../hooks/useNangoChat";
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
    strategy: TaskStrategy,
    approvalMode: ApprovalMode,
    workingDir?: string | null,
  ) => void;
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

type RenderBlock =
  | { kind: "item"; item: Exclude<ChatItem, { kind: "tool" }> }
  | { kind: "tool_group"; key: string; items: ToolCallEntry[] };

function groupConsecutiveTools(items: readonly ChatItem[]): RenderBlock[] {
  const blocks: RenderBlock[] = [];
  for (const item of items) {
    if (item.kind === "tool") {
      const entry: ToolCallEntry = {
        id: item.id,
        name: item.toolName,
        state: item.result === undefined ? "running" : item.isError ? "error" : "completed",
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
    } else {
      blocks.push({ kind: "item", item });
    }
  }
  return blocks;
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
  const workingDir =
    sessionId && sessionId in workingDirOverrides
      ? (workingDirOverrides[sessionId] ?? null)
      : (activeSession?.workingDir ?? null);
  const isExternalAgent = activeAgentId.startsWith("ext:");
  const defaultStrategy: TaskStrategy = activeAgent?.strategy ?? "react";
  const defaultApprovalMode: ApprovalMode = activeAgent?.approvalMode ?? "auto";
  const strategy = strategyOverride ?? defaultStrategy;
  const approvalMode = approvalOverride ?? defaultApprovalMode;

  const renderBlocks = useMemo(() => groupConsecutiveTools(items), [items]);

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

  function handleSubmit(attachments: ChatAttachment[]) {
    const trimmed = input.trim();
    if (!trimmed && attachments.length === 0) return;
    const attachBlocks = attachments
      .map((a) => `<attachment name="${a.name}">\n${a.content}\n</attachment>`)
      .join("\n\n");
    const fullText = [attachBlocks, trimmed].filter(Boolean).join("\n\n");
    onSend(fullText, strategy, approvalMode, workingDir);
    setInput("");
  }

  function handleRegenerate() {
    if (running || !lastUserPrompt) return;
    onSend(lastUserPrompt, strategy, approvalMode, workingDir);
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
                            <CollapsibleUserMessage text={item.text} />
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
                      </Message>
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
                        onResolve={(decision) => onResolveInteraction(item.interactionId, decision)}
                      />
                    );
                  }
                  if (item.kind === "error") {
                    return (
                      <div
                        key={item.id}
                        className="flex w-full max-w-[90%] items-start justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                      >
                        <div className="flex min-w-0 items-start gap-2">
                          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span className="break-words whitespace-pre-wrap">{item.text}</span>
                        </div>
                        {item.taskId && onRetryTask && !running && (
                          <button
                            type="button"
                            onClick={() => onRetryTask(item.taskId!)}
                            className="flex shrink-0 items-center gap-1 rounded border border-destructive/40 px-2 py-0.5 text-[11px] font-medium hover:bg-destructive/15"
                          >
                            <RotateCcw className="h-3 w-3" /> Retry
                          </button>
                        )}
                      </div>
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

          <PromptInput
            value={input}
            onChange={setInput}
            onSubmit={handleSubmit}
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
              if (!sessionId) return;
              setWorkingDirOverrides((prev) => ({ ...prev, [sessionId]: dir }));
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
