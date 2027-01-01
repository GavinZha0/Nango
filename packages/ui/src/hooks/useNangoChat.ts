// Self-owned WebSocket chat hook replacing CopilotKit (CanonicalEvent + Steering + HITL + client_tool).
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ApprovalMode,
  BlobRef,
  CanonicalEvent,
  CanvasBlockKind,
  CanvasUpsertPayload,
  InteractionRecord,
  MessageAttachment,
  RunEventRecord,
  SessionRecord,
  SuggestedReplyOption,
  TaskRecord,
  TaskStrategy,
  TokenUsage,
  WorkspaceContext,
  WsClientMessage,
  WsServerMessage,
  McpServerHealthDto,
} from "@nango/shared";
import { api } from "../lib/api";
import { useCanvasStore } from "../store/canvas";
import { useWorkbenchStore } from "../store/workbench";

export interface InteractionDecisionPayload {
  approved: boolean;
  answer?: string;
  selected?: string[];
  answeredBy?: string;
  feedback?: string;
}

export interface ChatSuggestions {
  options: SuggestedReplyOption[];
  multiple?: boolean;
}

export type ChatItem =
  | {
      id: string;
      kind: "message";
      role: "user" | "assistant" | "system";
      text: string;
      attachments?: MessageAttachment[];
      streaming?: boolean;
      usage?: TokenUsage;
      suggestions?: ChatSuggestions;
    }
  | {
      id: string;
      kind: "reasoning";
      text: string;
      streaming?: boolean;
      startedAt?: number;
      durationMs?: number;
    }
  | {
      id: string;
      kind: "tool";
      toolCallId: string;
      toolName: string;
      args: unknown;
      result?: unknown;
      blobRef?: BlobRef;
      ok?: boolean;
      durationMs?: number;
    }
  | {
      id: string;
      kind: "interaction";
      interactionId: string;
      interactionKind: string;
      title: string;
      payload: unknown;
      resolved?: boolean;
      answeredBy?: string;
    }
  | {
      id: string;
      kind: "error";
      text: string;
      title?: string;
      hint?: string;
      statusCode?: number;
      retryable?: boolean;
      details?: string;
      taskId?: string;
    }
  | {
      id: string;
      kind: "canvas_ref";
      itemId: string;
      toolCallId?: string;
      title: string;
      revision: number;
      blockKinds: CanvasBlockKind[];
      summary?: string;
    }
  | { id: string; kind: "notice"; text: string };

export interface UseNangoChatOptions {
  enabled: boolean;
  getWorkspaceContext?: () => WorkspaceContext | null;
  onBoardChange?: () => void;
  onWorkspaceUpdated?: () => void;
  onClientTool?: (name: string, args: unknown) => Promise<unknown>;
}

function finalizeStreamingReasoning(items: ChatItem[]): ChatItem[] {
  const now = Date.now();
  let changed = false;
  const next = items.map((it) => {
    if (it.kind === "reasoning" && it.streaming) {
      changed = true;
      return {
        ...it,
        streaming: false,
        durationMs: it.durationMs ?? (it.startedAt ? Math.max(0, now - it.startedAt) : undefined),
      };
    }
    return it;
  });
  return changed ? next : items;
}

function finalizeAllStreaming(items: ChatItem[]): ChatItem[] {
  const now = Date.now();
  let changed = false;
  const next = items.map((it) => {
    if (it.kind === "reasoning" && it.streaming) {
      changed = true;
      return {
        ...it,
        streaming: false,
        durationMs: it.durationMs ?? (it.startedAt ? Math.max(0, now - it.startedAt) : undefined),
      };
    }
    if (it.kind === "message" && it.streaming) {
      changed = true;
      return { ...it, streaming: false };
    }
    return it;
  });
  return changed ? next : items;
}

function eventsToChatItems(
  events: Array<RunEventRecord & { taskId: string }>,
  pendingInteractions: readonly InteractionRecord[] = [],
): ChatItem[] {
  const out: ChatItem[] = [];
  const seenToolCalls = new Set<string>();
  let pendingSuggestions: ChatSuggestions | null = null;
  for (const ev of events) {
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    if (ev.eventType === "reasoning.message") {
      const text = String(p.text ?? "");
      if (text.trim()) {
        out.push({
          id: `hist_rs_${ev.id}`,
          kind: "reasoning",
          text,
          durationMs: typeof p.durationMs === "number" ? p.durationMs : undefined,
        });
      }
    } else if (ev.eventType === "text.message") {
      const role = p.role as "user" | "assistant" | "system";
      if (role === "user" || role === "assistant") {
        const attachments = Array.isArray(p.attachments)
          ? (p.attachments as MessageAttachment[])
          : undefined;
        out.push({
          id: `hist_${ev.id}`,
          kind: "message",
          role,
          text: String(p.text ?? ""),
          ...(attachments?.length ? { attachments } : {}),
          ...(role === "assistant" && pendingSuggestions
            ? { suggestions: pendingSuggestions }
            : {}),
        });
        if (role === "assistant" && pendingSuggestions) pendingSuggestions = null;
      }
    } else if (ev.eventType === "ui.suggestions") {
      const options = Array.isArray(p.options) ? (p.options as SuggestedReplyOption[]) : [];
      if (options.length > 0) {
        const sugg: ChatSuggestions = {
          options,
          ...(p.multiple === true ? { multiple: true } : {}),
        };
        pendingSuggestions = sugg;
      }
    } else if (ev.eventType === "tool.call") {
      const callId = String(p.toolCallId);
      if (seenToolCalls.has(callId)) continue;
      seenToolCalls.add(callId);
      out.push({
        id: `hist_tc_${ev.id}`,
        kind: "tool",
        toolCallId: callId,
        toolName: String(p.toolName),
        args: p.args,
      });
    } else if (ev.eventType === "tool.result") {
      const callId = String(p.toolCallId);
      const target = out.find((it) => it.kind === "tool" && it.toolCallId === callId);
      if (target && target.kind === "tool") {
        target.result = p.result;
        if (p.blobRef && typeof p.blobRef === "object") target.blobRef = p.blobRef as BlobRef;
        target.ok = p.ok !== false;
        if (typeof p.durationMs === "number") target.durationMs = p.durationMs;
      }
    } else if (ev.eventType === "run.finished") {
      const usage = p.usage as TokenUsage | undefined;
      if (usage && typeof usage.totalTokens === "number") {
        for (let i = out.length - 1; i >= 0; i--) {
          const it = out[i];
          if (it && it.kind === "message" && it.role === "assistant") {
            it.usage = usage;
            break;
          }
        }
      }
    } else if (ev.eventType === "run.failed") {
      out.push({
        id: `hist_err_${ev.id}`,
        kind: "error",
        text: String(p.error ?? "Run failed"),
        ...(typeof p.title === "string" ? { title: p.title } : {}),
        ...(typeof p.hint === "string" ? { hint: p.hint } : {}),
        ...(typeof p.statusCode === "number" ? { statusCode: p.statusCode } : {}),
        ...(typeof p.retryable === "boolean" ? { retryable: p.retryable } : {}),
        ...(typeof p.details === "string" ? { details: p.details } : {}),
        taskId: ev.taskId,
      });
    } else if (ev.eventType === "canvas.upsert") {
      const cp = p as unknown as CanvasUpsertPayload;
      if (typeof cp.itemId === "string" && typeof cp.title === "string") {
        out.push({
          id: `hist_cnv_${ev.id}`,
          kind: "canvas_ref",
          itemId: cp.itemId,
          ...(typeof cp.provenance?.toolCallId === "string"
            ? { toolCallId: cp.provenance.toolCallId }
            : {}),
          title: cp.title,
          revision: typeof cp.revision === "number" ? cp.revision : 1,
          blockKinds: Array.isArray(cp.blockKinds) ? cp.blockKinds : [],
          ...(typeof cp.summary === "string" ? { summary: cp.summary } : {}),
        });
      }
    } else if (ev.eventType === "handoff.completed") {
      out.push({
        id: `hist_ho_${ev.id}`,
        kind: "notice",
        text: `Handed off to ${String(p.toAgentId)}: ${String(p.summary ?? "")}`,
      });
    }
  }
  if (pendingSuggestions) {
    for (let i = out.length - 1; i >= 0; i--) {
      const it = out[i];
      if (it && it.kind === "message" && it.role === "assistant") {
        it.suggestions = pendingSuggestions;
        break;
      }
    }
  }
  for (const int of pendingInteractions) {
    out.push({
      id: `int_${int.id}`,
      kind: "interaction",
      interactionId: int.id,
      interactionKind: int.kind,
      title: int.title,
      payload: int.payload,
      resolved: false,
    });
  }
  return out;
}

function sessionStorageKey(): string {
  const uid = useWorkbenchStore.getState().currentUser?.userId ?? "local";
  return `nango_active_session:${uid}`;
}

function loadSavedSessionId(): string | null {
  try {
    return sessionStorage.getItem(sessionStorageKey());
  } catch {
    return null;
  }
}

function persistSessionId(id: string | null): void {
  try {
    if (id) sessionStorage.setItem(sessionStorageKey(), id);
    else sessionStorage.removeItem(sessionStorageKey());
  } catch {
    // Ignore storage quota / private-mode restrictions.
  }
}

function createClientRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `creq_${crypto.randomUUID()}`;
  }
  return `creq_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function useNangoChat(opts: UseNangoChatOptions) {
  const [connected, setConnected] = useState(false);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(() => loadSavedSessionId());
  const [activeAgentId, setActiveAgentId] = useState("supervisor");
  const [running, setRunning] = useState(false);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [items, setItems] = useState<ChatItem[]>([]);
  const pendingLiveSuggestionsRef = useRef<ChatSuggestions | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reqSeq = useRef(0);
  const pendingAcks = useRef(
    new Map<
      string,
      {
        resolve: (data: unknown) => void;
        reject: (err: { code: string; message: string }) => void;
      }
    >(),
  );
  const sessionIdRef = useRef<string | null>(sessionId);
  const lastEventIdRef = useRef<string | null>(null);
  const optsRef = useRef(opts);
  useEffect(() => {
    optsRef.current = opts;
  }, [opts]);
  useEffect(() => {
    sessionIdRef.current = sessionId;
    persistSessionId(sessionId);
  }, [sessionId]);

  const sendRaw = useCallback((msg: WsClientMessage) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }, []);

  const rpc = useCallback(
    <T = unknown>(msg: WsClientMessage): Promise<T> => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject({ code: "UNAVAILABLE", message: "Not connected to daemon" });
      }
      const requestId = `req_${++reqSeq.current}`;
      return new Promise<T>((resolve, reject) => {
        pendingAcks.current.set(requestId, {
          resolve: (data) => resolve(data as T),
          reject,
        });
        sendRaw({ ...msg, requestId } as WsClientMessage);
      });
    },
    [sendRaw],
  );

  const handleCanonicalEvent = useCallback((ev: CanonicalEvent) => {
    if (sessionIdRef.current && ev.sessionId !== sessionIdRef.current) {
      if (
        ev.type === "interaction.requested" ||
        ev.type === "run.finished" ||
        ev.type === "run.failed"
      ) {
        optsRef.current.onBoardChange?.();
      }
      return;
    }
    if (ev.type === "run.started") {
      setActiveTaskId(ev.taskId);
      setRunning(true);
    } else if (ev.type === "reasoning.delta") {
      setItems((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.kind === "reasoning" && last.streaming) {
          return [...prev.slice(0, -1), { ...last, text: last.text + ev.payload.delta }];
        }
        return [
          ...prev,
          {
            id: `rs_${ev.runId}_${ev.stepNo}`,
            kind: "reasoning",
            text: ev.payload.delta,
            streaming: true,
            startedAt: Date.now(),
          },
        ];
      });
    } else if (ev.type === "reasoning.message") {
      setItems((prev) => {
        // Match the live reasoning item for this step (even if text.delta or tool.call came after it).
        const streamKeyPrefix = `rs_${ev.runId}_`;
        for (let i = prev.length - 1; i >= 0; i--) {
          const it = prev[i];
          if (
            it &&
            it.kind === "reasoning" &&
            (it.streaming || it.id.startsWith(streamKeyPrefix))
          ) {
            const next = [...prev];
            next[i] = {
              ...it,
              id: `rs_done_${ev.runId}_${ev.seq}`,
              text: ev.payload.text,
              streaming: false,
              durationMs:
                ev.payload.durationMs ??
                it.durationMs ??
                (it.startedAt ? Math.max(0, Date.now() - it.startedAt) : undefined),
            };
            return next;
          }
        }
        return [
          ...prev,
          {
            id: `rs_${ev.runId}_${ev.seq}`,
            kind: "reasoning",
            text: ev.payload.text,
            streaming: false,
            durationMs: ev.payload.durationMs,
          },
        ];
      });
    } else if (ev.type === "text.delta") {
      setItems((prev) => {
        const base = finalizeStreamingReasoning(prev);
        const last = base[base.length - 1];
        if (last && last.kind === "message" && last.role === "assistant" && last.streaming) {
          return [...base.slice(0, -1), { ...last, text: last.text + ev.payload.delta }];
        }
        return [
          ...base,
          {
            id: `stream_${ev.runId}_${ev.stepNo}`,
            kind: "message",
            role: "assistant",
            text: ev.payload.delta,
            streaming: true,
          },
        ];
      });
    } else if (ev.type === "text.message") {
      if (ev.payload.role === "assistant") {
        setItems((prev) => {
          const base = finalizeStreamingReasoning(prev);
          for (let i = base.length - 1; i >= 0; i--) {
            const it = base[i];
            if (it && it.kind === "message" && it.role === "assistant" && it.streaming) {
              const next = [...base];
              next[i] = { ...it, text: ev.payload.text, streaming: false };
              return next;
            }
          }
          return [
            ...base,
            {
              id: `msg_${ev.runId}_${ev.seq}`,
              kind: "message",
              role: "assistant",
              text: ev.payload.text,
            },
          ];
        });
      }
    } else if (ev.type === "tool.call") {
      setItems((prev) => {
        const base = finalizeStreamingReasoning(prev);
        if (base.some((it) => it.kind === "tool" && it.toolCallId === ev.payload.toolCallId)) {
          return base;
        }
        return [
          ...base,
          {
            id: `tc_${ev.payload.toolCallId}`,
            kind: "tool",
            toolCallId: ev.payload.toolCallId,
            toolName: ev.payload.toolName,
            args: ev.payload.args,
          },
        ];
      });
    } else if (ev.type === "tool.result") {
      setItems((prev) => {
        const base = finalizeStreamingReasoning(prev);
        const exists = base.some(
          (it) => it.kind === "tool" && it.toolCallId === ev.payload.toolCallId,
        );
        if (!exists) {
          return [
            ...base,
            {
              id: `tc_${ev.payload.toolCallId}`,
              kind: "tool",
              toolCallId: ev.payload.toolCallId,
              toolName: ev.payload.toolName,
              args: undefined,
              result: ev.payload.result,
              blobRef: ev.payload.blobRef,
              ok: ev.payload.ok !== false,
              durationMs: ev.payload.durationMs,
            },
          ];
        }
        return base.map((it) =>
          it.kind === "tool" && it.toolCallId === ev.payload.toolCallId
            ? {
                ...it,
                result: ev.payload.result,
                blobRef: ev.payload.blobRef ?? it.blobRef,
                ok: ev.payload.ok !== false,
                durationMs: ev.payload.durationMs,
              }
            : it,
        );
      });
    } else if (ev.type === "interaction.requested") {
      setRunning(false);
      setItems((prev) => {
        const finalized = finalizeAllStreaming(prev);
        if (
          finalized.some(
            (it) => it.kind === "interaction" && it.interactionId === ev.payload.interactionId,
          )
        ) {
          return finalized;
        }
        return [
          ...finalized,
          {
            id: `int_${ev.payload.interactionId}`,
            kind: "interaction",
            interactionId: ev.payload.interactionId,
            interactionKind: ev.payload.kind,
            title: ev.payload.title,
            payload: ev.payload.payload,
          },
        ];
      });
      optsRef.current.onBoardChange?.();
    } else if (ev.type === "interaction.resolved") {
      const dec = ev.payload.decision as { answeredBy?: string } | null | undefined;
      setItems((prev) =>
        prev.map((it) =>
          it.kind === "interaction" && it.interactionId === ev.payload.interactionId
            ? {
                ...it,
                resolved: true,
                ...(dec?.answeredBy ? { answeredBy: dec.answeredBy } : {}),
              }
            : it,
        ),
      );
      optsRef.current.onBoardChange?.();
    } else if (ev.type === "ui.suggestions") {
      const sugg: ChatSuggestions = {
        options: ev.payload.options,
        ...(ev.payload.multiple ? { multiple: true } : {}),
      };
      pendingLiveSuggestionsRef.current = sugg;
      setItems((prev) => {
        const next = [...prev];
        for (let i = next.length - 1; i >= 0; i--) {
          const it = next[i];
          if (it && it.kind === "message" && it.role === "assistant") {
            next[i] = { ...it, suggestions: sugg };
            return next;
          }
        }
        return prev;
      });
    } else if (ev.type === "handoff.completed") {
      setActiveAgentId(ev.payload.toAgentId);
      setItems((prev) => [
        ...finalizeAllStreaming(prev),
        {
          id: `ho_${ev.seq}`,
          kind: "notice",
          text: `Handed off to ${ev.payload.toAgentId}: ${ev.payload.summary}`,
        },
      ]);
    } else if (ev.type === "canvas.upsert") {
      const cp = ev.payload;
      useCanvasStore.getState().applyUpsertEvent(ev.sessionId, cp, ev.timestamp);
      setItems((prev) => [
        ...finalizeStreamingReasoning(prev),
        {
          id: `cnv_${ev.runId}_${ev.seq}`,
          kind: "canvas_ref",
          itemId: cp.itemId,
          ...(typeof cp.provenance?.toolCallId === "string"
            ? { toolCallId: cp.provenance.toolCallId }
            : {}),
          title: cp.title,
          revision: cp.revision,
          blockKinds: cp.blockKinds,
          ...(cp.summary !== undefined ? { summary: cp.summary } : {}),
        },
      ]);
    } else if (ev.type === "run.finished") {
      if (ev.payload.status === "sleeping") {
        setRunning(true);
        setActiveTaskId(ev.taskId);
        setItems((prev) => [
          ...finalizeAllStreaming(prev),
          {
            id: `sleep_${ev.runId}_${ev.seq}`,
            kind: "notice",
            text: "Waiting for background task to complete…",
          },
        ]);
        optsRef.current.onBoardChange?.();
        return;
      }
      setRunning(false);
      setActiveTaskId(null);
      const usage = ev.payload.usage;
      const pendingSugg = pendingLiveSuggestionsRef.current;
      pendingLiveSuggestionsRef.current = null;
      setItems((prev) => {
        const finalized = finalizeAllStreaming(prev);
        if ((!usage || usage.totalTokens <= 0) && !pendingSugg) return finalized;
        const next = [...finalized];
        for (let i = next.length - 1; i >= 0; i--) {
          const it = next[i];
          if (it && it.kind === "message" && it.role === "assistant") {
            next[i] = {
              ...it,
              ...(usage && usage.totalTokens > 0 ? { usage } : {}),
              ...(pendingSugg ? { suggestions: pendingSugg } : {}),
            };
            break;
          }
        }
        return next;
      });
      optsRef.current.onBoardChange?.();
    } else if (ev.type === "run.failed") {
      setRunning(false);
      setActiveTaskId(null);
      setItems((prev) => [
        ...finalizeAllStreaming(prev),
        {
          id: `err_${ev.runId}_${ev.seq}`,
          kind: "error",
          text: ev.payload.error || "Run failed",
          ...(ev.payload.title ? { title: ev.payload.title } : {}),
          ...(ev.payload.hint ? { hint: ev.payload.hint } : {}),
          ...(ev.payload.statusCode !== undefined ? { statusCode: ev.payload.statusCode } : {}),
          ...(ev.payload.retryable !== undefined ? { retryable: ev.payload.retryable } : {}),
          ...(ev.payload.details ? { details: ev.payload.details } : {}),
          taskId: ev.taskId,
        },
      ]);
      optsRef.current.onBoardChange?.();
    }
  }, []);

  useEffect(() => {
    if (!opts.enabled) return;
    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      if (closed) return;
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      let qs = "";
      try {
        const { ticket } = await api.authIssueWsTicket();
        if (closed) return;
        qs = `?ticket=${encodeURIComponent(ticket)}`;
      } catch {
        if (!closed) {
          reconnectTimer = setTimeout(() => void connect(), 2000);
        }
        return;
      }
      const ws = new WebSocket(`${proto}//${location.host}/ws${qs}`);
      wsRef.current = ws;

      ws.onopen = async () => {
        setConnected(true);
        void useWorkbenchStore.getState().refreshNotifications();
        try {
          const listed = await api.listSessions(50);
          setSessions(listed.items);
          // Preserve selected conversation per user across reconnects and catch up snapshot/events.
          const currentId = sessionIdRef.current ?? loadSavedSessionId();
          const exists = currentId ? listed.items.some((s) => s.id === currentId) : false;
          if (currentId && exists) {
            sessionIdRef.current = currentId;
            setSessionId(currentId);
            sendRaw({
              type: "session.subscribe",
              sessionId: currentId,
              ...(lastEventIdRef.current ? { afterEventId: lastEventIdRef.current } : {}),
            });
            const hist = await api.getSessionEvents(currentId);
            lastEventIdRef.current = hist.lastEventId ?? null;
            setActiveAgentId(hist.session.activeAgentId);
            setItems(eventsToChatItems(hist.events, hist.pendingInteractions ?? []));
            useCanvasStore
              .getState()
              .hydrate(hist.session.id, hist.canvasItems ?? [], hist.savedArtifacts ?? {});
            setActiveTaskId(hist.activeTaskId ?? null);
            setRunning(Boolean(hist.activeTaskId));
            optsRef.current.onBoardChange?.();
          } else if (currentId && !exists) {
            sessionIdRef.current = null;
            lastEventIdRef.current = null;
            setSessionId(null);
            setItems([]);
            useCanvasStore.getState().clear();
            setRunning(false);
            setActiveTaskId(null);
          }
        } catch {
          // Ignore transient list errors; history can be refreshed manually.
        }
      };

      ws.onmessage = async (evt) => {
        const msg = JSON.parse(String(evt.data)) as WsServerMessage;
        if (msg.type === "rpc.ack") {
          const pending = pendingAcks.current.get(msg.requestId);
          if (pending) {
            pendingAcks.current.delete(msg.requestId);
            if (msg.ok) {
              pending.resolve(msg.data);
            } else {
              pending.reject({
                code: msg.code ?? "INTERNAL",
                message: msg.error || "Request failed",
              });
            }
          }
        } else if (msg.type === "event") {
          handleCanonicalEvent(msg.event);
        } else if (msg.type === "error") {
          setItems((prev) => [
            ...prev,
            { id: `ws_err_${Date.now()}`, kind: "error", text: msg.message || "Request error" },
          ]);
        } else if (msg.type === "workspace.updated") {
          optsRef.current.onWorkspaceUpdated?.();
        } else if (msg.type === "mcp.health") {
          useWorkbenchStore.getState().setMcpHealthList(msg.servers as McpServerHealthDto[]);
        } else if (msg.type === "notification") {
          const wb = useWorkbenchStore.getState();
          wb.pushNotification(msg.notification);
          optsRef.current.onBoardChange?.();
          if (
            typeof document !== "undefined" &&
            document.visibilityState !== "visible" &&
            typeof Notification !== "undefined" &&
            Notification.permission === "granted"
          ) {
            const p = (msg.notification.payload ?? {}) as {
              title?: string;
              summary?: string;
              error?: string;
            };
            const sysNotif = new Notification(p.title || "Nango notification", {
              body: p.error || p.summary || undefined,
              silent: true,
            });
            sysNotif.onclick = () => {
              window.focus();
              wb.navigate(`/tasks/${encodeURIComponent(msg.notification.taskId)}`);
            };
          }
        } else if (msg.type === "client_tool.request") {
          const handler = optsRef.current.onClientTool;
          if (!handler) {
            sendRaw({
              type: "client_tool.result",
              callId: msg.callId,
              ok: false,
              error: "No client_tool handler",
            });
            return;
          }
          try {
            const result = await handler(msg.name, msg.args);
            sendRaw({ type: "client_tool.result", callId: msg.callId, ok: true, result });
          } catch (err) {
            sendRaw({
              type: "client_tool.result",
              callId: msg.callId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      };

      ws.onclose = () => {
        setConnected(false);
        wsRef.current = null;
        if (!closed) {
          reconnectTimer = setTimeout(connect, 1500);
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [opts.enabled, sendRaw, handleCanonicalEvent]);

  const sendMessage = useCallback(
    async (
      text: string,
      strategy?: TaskStrategy,
      approvalMode?: ApprovalMode,
      workingDir?: string | null,
      attachments?: MessageAttachment[],
      answersInteractionId?: string,
    ): Promise<boolean> => {
      const trimmed = text.trim();
      const hasAttachments = Boolean(attachments && attachments.length > 0);
      if (!trimmed && !hasAttachments) return false;
      let targetSessionId = sessionIdRef.current;
      if (!targetSessionId) {
        try {
          const created = await rpc<{ session: SessionRecord }>({
            type: "session.create",
            activeAgentId,
          });
          if (!created?.session) return false;
          targetSessionId = created.session.id;
          sessionIdRef.current = targetSessionId;
          setSessionId(targetSessionId);
          setActiveAgentId(created.session.activeAgentId);
          setSessions((prev) => [created.session, ...prev]);
        } catch (err) {
          const msg =
            err && typeof err === "object" && "message" in err
              ? String((err as { message: unknown }).message)
              : "Failed to create session";
          setItems((prev) => [...prev, { id: `rpc_err_${Date.now()}`, kind: "error", text: msg }]);
          return false;
        }
      }
      const optimisticId = `u_${Date.now()}`;
      setItems((prev) => [
        ...prev,
        {
          id: optimisticId,
          kind: "message",
          role: "user",
          text: trimmed,
          ...(hasAttachments ? { attachments } : {}),
        },
      ]);
      if (running) {
        if (!trimmed) return true;
        try {
          await rpc({ type: "steering.send", sessionId: targetSessionId, text: trimmed });
          return true;
        } catch (err) {
          const msg =
            err && typeof err === "object" && "message" in err
              ? String((err as { message: unknown }).message)
              : "Steering message rejected";
          // Keep running & activeTaskId intact when steering is rejected.
          setItems((prev) => [
            ...prev.filter((it) => it.id !== optimisticId),
            { id: `rpc_err_${Date.now()}`, kind: "error", text: msg },
          ]);
          return false;
        }
      } else {
        setRunning(true);
        const fallbackTitle = attachments?.[0]?.name ?? "Image attachment";
        let prevSessionsSnapshot: SessionRecord[] | null = null;
        setSessions((prev) => {
          prevSessionsSnapshot = prev;
          return prev.map((s) =>
            s.id === targetSessionId
              ? {
                  ...s,
                  title: s.title ?? (trimmed || fallbackTitle).slice(0, 80),
                  ...(workingDir !== undefined ? { workingDir } : {}),
                  updatedAt: new Date().toISOString(),
                }
              : s,
          );
        });
        const workspaceContext = optsRef.current.getWorkspaceContext?.() ?? undefined;
        const browserTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
        try {
          const res = await rpc<{ task?: TaskRecord; answeredInteraction?: InteractionRecord }>({
            type: "run.start",
            clientRequestId: createClientRequestId(),
            ...(answersInteractionId ? { answersInteractionId } : {}),
            sessionId: targetSessionId,
            goal: trimmed,
            ...(hasAttachments ? { attachments } : {}),
            ...(strategy ? { strategy } : {}),
            ...(approvalMode ? { approvalMode } : {}),
            ...(workingDir !== undefined ? { workingDir } : {}),
            ...(browserTimeZone ? { timezone: browserTimeZone } : {}),
            ...(workspaceContext ? { workspaceContext } : {}),
          });
          if (res?.answeredInteraction) {
            const answeredId = res.answeredInteraction.id;
            setItems((prev) =>
              prev.map((it) =>
                it.kind === "interaction" && it.interactionId === answeredId
                  ? { ...it, resolved: true, answeredBy: "chat" }
                  : it,
              ),
            );
          }
          if (res?.task?.id) setActiveTaskId(res.task.id);
          optsRef.current.onBoardChange?.();
          return true;
        } catch (err) {
          const msg =
            err && typeof err === "object" && "message" in err
              ? String((err as { message: unknown }).message)
              : "Request rejected";
          setRunning(false);
          if (prevSessionsSnapshot) {
            setSessions(prevSessionsSnapshot);
          }
          setItems((prev) => [
            ...prev.filter((it) => it.id !== optimisticId),
            { id: `rpc_err_${Date.now()}`, kind: "error", text: msg },
          ]);
          return false;
        }
      }
    },
    [activeAgentId, running, rpc],
  );

  const resolveInteraction = useCallback(
    async (interactionId: string, decision: InteractionDecisionPayload) => {
      try {
        await rpc({ type: "interaction.resolve", interactionId, decision });
        setItems((prev) =>
          prev.map((it) =>
            it.kind === "interaction" && it.interactionId === interactionId
              ? { ...it, resolved: true }
              : it,
          ),
        );
        setRunning(true);
        optsRef.current.onBoardChange?.();
      } catch (err) {
        const msg =
          err && typeof err === "object" && "message" in err
            ? String((err as { message: unknown }).message)
            : "Interaction reply rejected";
        setItems((prev) => [...prev, { id: `rpc_err_${Date.now()}`, kind: "error", text: msg }]);
      }
    },
    [rpc],
  );

  const cancelTask = useCallback(
    async (taskId: string) => {
      await rpc({ type: "task.cancel", taskId });
      setRunning(false);
      setActiveTaskId(null);
      optsRef.current.onBoardChange?.();
    },
    [rpc],
  );

  const stopActiveRun = useCallback(async () => {
    if (!activeTaskId) return;
    await cancelTask(activeTaskId);
  }, [activeTaskId, cancelTask]);

  const retryTask = useCallback(
    async (taskId: string) => {
      setRunning(true);
      setActiveTaskId(taskId);
      await rpc({ type: "task.retry", taskId });
      optsRef.current.onBoardChange?.();
    },
    [rpc],
  );

  const selectSession = useCallback(
    async (id: string) => {
      sessionIdRef.current = id;
      sendRaw({ type: "session.subscribe", sessionId: id });
      const hist = await api.getSessionEvents(id);
      lastEventIdRef.current = hist.lastEventId ?? null;
      setSessionId(hist.session.id);
      setActiveAgentId(hist.session.activeAgentId);
      setItems(eventsToChatItems(hist.events, hist.pendingInteractions ?? []));
      useCanvasStore
        .getState()
        .hydrate(hist.session.id, hist.canvasItems ?? [], hist.savedArtifacts ?? {});
      setActiveTaskId(hist.activeTaskId ?? null);
      setRunning(Boolean(hist.activeTaskId));
    },
    [sendRaw],
  );

  const newSession = useCallback(async (agentId?: string) => {
    sessionIdRef.current = null;
    lastEventIdRef.current = null;
    setSessionId(null);
    if (agentId) setActiveAgentId(agentId);
    setItems([]);
    useCanvasStore.getState().clear();
    setRunning(false);
    setActiveTaskId(null);
  }, []);

  const switchAgent = useCallback(
    async (agentId: string) => {
      if (!sessionId) {
        setActiveAgentId(agentId);
        return;
      }
      if (items.length === 0 && !running) {
        const { session } = await api.updateSession(sessionId, { activeAgentId: agentId });
        setActiveAgentId(session.activeAgentId);
        setSessions((prev) => prev.map((s) => (s.id === session.id ? session : s)));
        return;
      }
      await newSession(agentId);
    },
    [sessionId, items.length, running, newSession],
  );

  const refreshSessions = useCallback(async (agentId?: string) => {
    const listed = await api.listSessions(50, agentId);
    setSessions(listed.items);
  }, []);

  const updateSessionMeta = useCallback(
    async (id: string, patch: { title?: string | null; pinned?: boolean }) => {
      const { session } = await api.updateSession(id, patch);
      setSessions((prev) => {
        const next = prev.map((s) => (s.id === id ? session : s));
        return next.sort(
          (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt),
        );
      });
    },
    [],
  );

  const deleteSession = useCallback(
    async (id: string) => {
      await api.deleteSession(id);
      const remaining = sessions.filter((s) => s.id !== id);
      setSessions(remaining);
      if (sessionIdRef.current === id) {
        await newSession(activeAgentId);
      }
    },
    [sessions, newSession, activeAgentId],
  );

  return {
    connected,
    sessions,
    sessionId,
    activeAgentId,
    running,
    activeTaskId,
    items,
    sendMessage,
    resolveInteraction,
    cancelTask,
    stopActiveRun,
    retryTask,
    selectSession,
    newSession,
    switchAgent,
    refreshSessions,
    updateSessionMeta,
    deleteSession,
  };
}
