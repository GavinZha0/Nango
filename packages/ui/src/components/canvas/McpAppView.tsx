// SEP-1865 MCP Apps host view backed by the separate static sandbox origin proxy.
import { useEffect, useRef, useState } from "react";
import type {
  McpAppBlockPayload,
  OutcomeRendererMode,
  OutcomeRendererSurface,
} from "@nango/shared";
import { api } from "../../lib/api";
import { useCanvasStore } from "../../store/canvas";
import { useWorkbenchStore } from "../../store/workbench";

export interface McpAppViewProps {
  payload: McpAppBlockPayload;
  surface: OutcomeRendererSurface;
  mode: OutcomeRendererMode;
}

export function McpAppView({ payload, surface, mode }: McpAppViewProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [sandboxOrigin, setSandboxOrigin] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const theme = useWorkbenchStore((s) => s.theme);
  const sessionId = useCanvasStore((s) => s.sessionId);

  useEffect(() => {
    let active = true;
    void api
      .getMcpAppsConfig()
      .then((res) => {
        if (!active) return;
        if (!res.sandboxOrigin) {
          setError("MCP Apps sandbox origin is not configured.");
        } else {
          setSandboxOrigin(res.sandboxOrigin);
        }
      })
      .catch(() => {
        if (active) setError("Failed to load MCP Apps sandbox configuration.");
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!sandboxOrigin) return;
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== sandboxOrigin) return;
      const win = iframeRef.current?.contentWindow;
      if (!win || ev.source !== win) return;
      const msg = ev.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== "object") return;

      if (msg.nangoProxy === "ready") {
        win.postMessage(
          { nangoProxy: "load", html: payload.html, csp: payload.csp ?? null },
          sandboxOrigin,
        );
        // Send SEP-1865 host context & initial tool input/result notifications after iframe mounts.
        setTimeout(() => {
          win.postMessage(
            {
              jsonrpc: "2.0",
              method: "ui/notifications/host-context-changed",
              params: { theme, mode },
            },
            sandboxOrigin,
          );
          if (payload.toolInput !== undefined) {
            win.postMessage(
              {
                jsonrpc: "2.0",
                method: "ui/notifications/tool-input",
                params: { arguments: payload.toolInput },
              },
              sandboxOrigin,
            );
          }
          if (payload.toolResult !== undefined) {
            win.postMessage(
              {
                jsonrpc: "2.0",
                method: "ui/notifications/tool-result",
                params: payload.toolResult,
              },
              sandboxOrigin,
            );
          }
        }, 50);
        return;
      }

      if (msg.jsonrpc === "2.0" && msg.method === "ui/initialize") {
        win.postMessage(
          {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2026-01-26",
              hostInfo: { name: "Nango", version: "0.2.0" },
              hostCapabilities: { serverTools: mode === "live" },
              hostContext: { theme, mode },
            },
          },
          sandboxOrigin,
        );
        return;
      }

      if (msg.jsonrpc === "2.0" && msg.method === "tools/call") {
        const rpcId = msg.id;
        if (mode !== "live") {
          win.postMessage(
            {
              jsonrpc: "2.0",
              id: rpcId,
              error: { code: -32601, message: "tools/call is disabled in snapshot mode." },
            },
            sandboxOrigin,
          );
          return;
        }
        const params = (msg.params ?? {}) as { name?: string; arguments?: unknown };
        if (typeof params.name !== "string") {
          win.postMessage(
            {
              jsonrpc: "2.0",
              id: rpcId,
              error: { code: -32602, message: "Missing tool name." },
            },
            sandboxOrigin,
          );
          return;
        }
        void api
          .callMcpAppTool({
            serverId: payload.serverId,
            toolName: params.name,
            args: params.arguments ?? {},
            ...(sessionId ? { sessionId } : {}),
          })
          .then((res) => {
            win.postMessage({ jsonrpc: "2.0", id: rpcId, result: res.result }, sandboxOrigin);
          })
          .catch((err) => {
            win.postMessage(
              {
                jsonrpc: "2.0",
                id: rpcId,
                error: {
                  code: -32000,
                  message: err instanceof Error ? err.message : "MCP App tool call failed.",
                },
              },
              sandboxOrigin,
            );
          });
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [sandboxOrigin, payload, theme, mode, sessionId]);

  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
        {error}
      </div>
    );
  }
  if (!sandboxOrigin) {
    return (
      <div className="flex h-72 items-center justify-center text-xs text-muted-foreground">
        Initializing MCP App sandbox…
      </div>
    );
  }

  const heightClass =
    surface === "maximized" || surface === "viewer" ? "h-full min-h-[500px]" : "h-72";

  return (
    <iframe
      ref={iframeRef}
      title={`MCP App: ${payload.serverId}/${payload.rawToolName}`}
      src={`${sandboxOrigin}/sandbox-proxy.html`}
      // SECURITY: Outer proxy iframe runs on a distinct static sandboxOrigin; inner iframe omits allow-same-origin.
      // oxlint-disable-next-line react/iframe-missing-sandbox
      sandbox="allow-scripts allow-same-origin"
      referrerPolicy="no-referrer"
      className={`w-full rounded-lg border border-border bg-white ${heightClass}`}
    />
  );
}
