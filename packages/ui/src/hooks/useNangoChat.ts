// Self-owned WebSocket chat hook replacing CopilotKit (CanonicalEvent + Steering + HITL + client_tool).
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CanonicalEvent,
  RunEventRecord,
  SessionRecord,
  TaskStrategy,
  WorkspaceContext,
  WsClientMessage,
  WsServerMessage,
} from "@nango/shared";
import { api, getStoredToken, type McpServerHealthDto } from "../lib/api";
import { useWorkbenchStore } from "../store/workbench";

export type ChatItem =
  | {
      id: string;
      kind: "message";
      role: "user" | "assistant" | "system";
      text: string;
      streaming?: boolean;
    }
  | {
      id: string;
      kind: "tool";
      toolCallId: string;
      toolName: string;
      args: unknown;
      result?: unknown;
      isError?: boolean;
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
    }
  | { id: string; kind: "notice"; text: string };

export interface UseNangoChatOptions {
  enabled: boolean;
  getWorkspaceContext?: () => WorkspaceContext | null;
  onBoardChange?: () => void;
  onWorkspaceUpdated?: () => void;
  onClientTool?: (name: string, args: unknown) => Promise<unknown>;
}

function eventsToChatItems(events: Array<RunEventRecord & { taskId: string }>): ChatItem[] {
  const out: ChatItem[] = [];
  const seenToolCalls = new Set<string>();
  for (const ev of events) {
    const p = (ev.payload ?? {}) as Record<string, unknown>;
    if (ev.eventType === "text.message") {
      const role = p.role as "user" | "assistant" | "system";
      if (role === "user" || role === "assistant") {
        out.push({ id: `hist_${ev.id}`, kind: "message", role, text: String(p.text ?? "") });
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
        target.isError = Boolean(p.isError);
        if (typeof p.durationMs === "number") target.durationMs = p.durationMs;
      }
    } else if (ev.eventType === "handoff.completed") {
      out.push({
        id: `hist_ho_${ev.id}`,
        kind: "notice",
        text: `Handed off to ${String(p.toAgentId)}: ${String(p.summary ?? "")}`,
      });
    }
  }
  return out;
}

export function useNangoChat(opts: UseNangoChatOptions) {
  const [connected, setConnected] = useState(false);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [activeAgentId, setActiveAgentId] = useState("supervisor");
  const [running, setRunning] = useState(false);
  const [items, setItems] = useState<ChatItem[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const reqSeq = useRef(0);
  const pendingAcks = useRef(new Map<string, (data: unknown) => void>());
  const sessionIdRef = useRef<string | null>(sessionId);
  const optsRef = useRef(opts);
  useEffect(() => {
    optsRef.current = opts;
  }, [opts]);
  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  const sendRaw = useCallback((msg: WsClientMessage) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }, []);

  const rpc = useCallback(
    <T = unknown>(msg: WsClientMessage): Promise<T> => {
      const requestId = `req_${++reqSeq.current}`;
      return new Promise<T>((resolve) => {
        pendingAcks.current.set(requestId, (data) => resolve(data as T));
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
    if (ev.type === "text.delta") {
      setItems((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.kind === "message" && last.role === "assistant" && last.streaming) {
          return [...prev.slice(0, -1), { ...last, text: last.text + ev.payload.delta }];
        }
        return [
          ...prev,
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
          const last = prev[prev.length - 1];
          if (last && last.kind === "message" && last.role === "assistant" && last.streaming) {
            return [...prev.slice(0, -1), { ...last, text: ev.payload.text, streaming: false }];
          }
          return [
            ...prev,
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
      setItems((prev) =>
        prev.some((it) => it.kind === "tool" && it.toolCallId === ev.payload.toolCallId)
          ? prev
          : [
              ...prev,
              {
                id: `tc_${ev.payload.toolCallId}`,
                kind: "tool",
                toolCallId: ev.payload.toolCallId,
                toolName: ev.payload.toolName,
                args: ev.payload.args,
              },
            ],
      );
    } else if (ev.type === "tool.result") {
      setItems((prev) =>
        prev.map((it) =>
          it.kind === "tool" && it.toolCallId === ev.payload.toolCallId
            ? {
                ...it,
                result: ev.payload.result,
                isError: ev.payload.isError,
                durationMs: ev.payload.durationMs,
              }
            : it,
        ),
      );
    } else if (ev.type === "interaction.requested") {
      setRunning(false);
      setItems((prev) => [
        ...prev,
        {
          id: `int_${ev.payload.interactionId}`,
          kind: "interaction",
          interactionId: ev.payload.interactionId,
          interactionKind: ev.payload.kind,
          title: ev.payload.title,
          payload: ev.payload.payload,
        },
      ]);
      optsRef.current.onBoardChange?.();
    } else if (ev.type === "handoff.completed") {
      setActiveAgentId(ev.payload.toAgentId);
      setItems((prev) => [
        ...prev,
        {
          id: `ho_${ev.seq}`,
          kind: "notice",
          text: `Handed off to ${ev.payload.toAgentId}: ${ev.payload.summary}`,
        },
      ]);
    } else if (ev.type === "run.finished" || ev.type === "run.failed") {
      setRunning(false);
      optsRef.current.onBoardChange?.();
    }
  }, []);

  useEffect(() => {
    if (!opts.enabled) return;
    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const token = getStoredToken();
      const qs = token ? `?token=${encodeURIComponent(token)}` : "";
      const ws = new WebSocket(`${proto}//${location.host}/ws${qs}`);
      wsRef.current = ws;

      ws.onopen = async () => {
        setConnected(true);
        try {
          const listed = await api.listSessions(20);
          setSessions(listed.items);
          const latest = listed.items[0];
          if (latest) {
            sessionIdRef.current = latest.id;
            setSessionId(latest.id);
            setActiveAgentId(latest.activeAgentId);
            sendRaw({ type: "session.subscribe", sessionId: latest.id });
            const hist = await api.getSessionEvents(latest.id);
            setItems(eventsToChatItems(hist.events));
            return;
          }
        } catch {
          // Fall through to creating a fresh session.
        }
        const res = await rpc<{ session: SessionRecord }>({ type: "session.create" });
        if (res?.session) {
          sessionIdRef.current = res.session.id;
          setSessionId(res.session.id);
          setActiveAgentId(res.session.activeAgentId);
          setSessions([res.session]);
        }
      };

      ws.onmessage = async (evt) => {
        const msg = JSON.parse(String(evt.data)) as WsServerMessage;
        if (msg.type === "rpc.ack") {
          const resolver = pendingAcks.current.get(msg.requestId);
          if (resolver) {
            pendingAcks.current.delete(msg.requestId);
            resolver(msg.ok ? msg.data : null);
          }
        } else if (msg.type === "event") {
          handleCanonicalEvent(msg.event);
        } else if (msg.type === "workspace.updated") {
          optsRef.current.onWorkspaceUpdated?.();
        } else if (msg.type === "mcp.health") {
          useWorkbenchStore.getState().setMcpHealthList(msg.servers as McpServerHealthDto[]);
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
  }, [opts.enabled, rpc, sendRaw, handleCanonicalEvent]);

  const sendMessage = useCallback(
    async (text: string, strategy: TaskStrategy = "react") => {
      const trimmed = text.trim();
      if (!trimmed || !sessionId) return;
      setItems((prev) => [
        ...prev,
        { id: `u_${Date.now()}`, kind: "message", role: "user", text: trimmed },
      ]);
      if (running) {
        await rpc({ type: "steering.send", sessionId, text: trimmed });
      } else {
        setRunning(true);
        const workspaceContext = optsRef.current.getWorkspaceContext?.() ?? undefined;
        await rpc({
          type: "run.start",
          sessionId,
          goal: trimmed,
          strategy,
          ...(workspaceContext ? { workspaceContext } : {}),
        });
        optsRef.current.onBoardChange?.();
      }
    },
    [running, rpc, sessionId],
  );

  const resolveInteraction = useCallback(
    async (interactionId: string, approved: boolean) => {
      setItems((prev) =>
        prev.map((it) =>
          it.kind === "interaction" && it.interactionId === interactionId
            ? { ...it, resolved: true }
            : it,
        ),
      );
      setRunning(true);
      await rpc({ type: "interaction.resolve", interactionId, decision: { approved } });
      optsRef.current.onBoardChange?.();
    },
    [rpc],
  );

  const cancelTask = useCallback(
    async (taskId: string) => {
      await rpc({ type: "task.cancel", taskId });
      setRunning(false);
      optsRef.current.onBoardChange?.();
    },
    [rpc],
  );

  const retryTask = useCallback(
    async (taskId: string) => {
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
      setSessionId(hist.session.id);
      setActiveAgentId(hist.session.activeAgentId);
      setItems(eventsToChatItems(hist.events));
      setRunning(false);
    },
    [sendRaw],
  );

  const newSession = useCallback(
    async (agentId?: string) => {
      const res = await rpc<{ session: SessionRecord }>({
        type: "session.create",
        activeAgentId: agentId,
      });
      if (res?.session) {
        sessionIdRef.current = res.session.id;
        setSessionId(res.session.id);
        setActiveAgentId(res.session.activeAgentId);
        setSessions((prev) => [res.session, ...prev]);
        setItems([]);
        setRunning(false);
      }
    },
    [rpc],
  );

  return {
    connected,
    sessions,
    sessionId,
    activeAgentId,
    running,
    items,
    sendMessage,
    resolveInteraction,
    cancelTask,
    retryTask,
    selectSession,
    newSession,
  };
}
