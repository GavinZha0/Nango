"use client";

/**
 * A2uiBlockRenderer — renders an `A2uiBlock` inside Outcomes or saved
 * Artifact detail views using CopilotKit's native `standardUI` and
 * `SurfaceView` (backed by `recharts` for `Chart` components).
 *
 * Operates in two modes automatically:
 * - **Live mode** (when rendered in `/outcomes` for the currently active chat
 *   thread): attaches to the right panel's live `GenerativeUIRuntime` via
 *   `useA2uiLiveBridgeStore` so `Form` submissions, `Button`/`FollowUp` actions,
 *   and `dataModel` inputs flow directly back to the active chat agent.
 * - **Snapshot mode** (historical threads, switched agents, or `/artifact/[id]`):
 *   renders inside an isolated local `GenerativeUISurfaceManager` where local
 *   controls (`Tabs`, `Slider`, `calc`) and workspace functions (`copyToClipboard`)
 *   still work, while agent-bound actions show a read-only notice.
 */

import { useEffect, useLayoutEffect, useMemo, useState, type ReactElement } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { toast } from "sonner";
import {
  createGenerativeUIDispatcher,
  GenerativeUISurfaceManager,
} from "@copilotkit/core/generative-ui";
import {
  createGenerativeUI,
  standardUI,
} from "@copilotkit/react-core/v2/generative-ui";
import {
  GenerativeUIHostContext,
  GenerativeUIRuntimeContext,
  SurfaceView,
  useGenerativeUIHost,
  useManagerVersion,
  type GenerativeUIErrorBoundaryConfig,
  type GenerativeUINodeFallbackProps,
  type GenerativeUIRuntime,
} from "@copilotkit/react-core/v2/generative-ui/native";
import {
  GenerativeUIError,
  STANDARD_CATALOG_ID,
} from "@copilotkit/shared/generative-ui";
import {
  NANGO_A2UI_FUNCTIONS,
  registerNangoA2UiFunctions,
} from "@/lib/generative-ui/functions";
import { surfaceHasAgentActions } from "@/lib/generative-ui/surface";
import { NANGO_A2UI_THEME } from "@/lib/generative-ui/theme";
import { useA2uiLiveBridgeStore } from "@/store/a2ui-live-bridge";
import { useSidebarStore } from "@/store/sidebar";
import type { A2uiBlock } from "@/store/outcome-store";

export interface A2UiContextInfo {
  threadId: string | null;
  agentId: string | null;
}

interface Props {
  block: A2uiBlock;
  size?: "compact" | "large";
  /** Present when rendered inside `/outcomes`; omitted for saved `/artifact/[id]` snapshots. */
  a2uiContext?: A2UiContextInfo;
}

function resolveCatalogForSurface(catalogId: string) {
  return createGenerativeUI({
    id: catalogId || STANDARD_CATALOG_ID,
    extends: [standardUI],
    functions: NANGO_A2UI_FUNCTIONS,
    components: {},
  });
}

// CONTRACT: Keep host fallback components at module scope so React never
// remounts generated surfaces across parent re-renders.
function NangoNodeFallback({
  message,
  componentId,
  retry,
}: GenerativeUINodeFallbackProps): ReactElement {
  return (
    <div
      role="alert"
      data-generative-ui-error={componentId}
      className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
    >
      <span>Could not render this section: {message}</span>
      {retry ? (
        <button
          type="button"
          onClick={retry}
          className="ml-2 cursor-pointer underline underline-offset-2 hover:opacity-80"
        >
          Retry
        </button>
      ) : null}
    </div>
  );
}

const renderErrorFallback: NonNullable<GenerativeUIErrorBoundaryConfig["fallback"]> = ({
  error,
  retry,
  componentId,
}) => <NangoNodeFallback message={error.message} componentId={componentId} retry={retry} />;

export function A2uiBlockRenderer({
  block,
  size = "compact",
  a2uiContext,
}: Props): ReactElement {
  const parentHost = useGenerativeUIHost();
  const bridge = useA2uiLiveBridgeStore((s) => s.bridge);
  const [rejectedOpen, setRejectedOpen] = useState(false);

  const host = useMemo(
    () => ({ ...parentHost, NodeFallback: NangoNodeFallback }),
    [parentHost],
  );

  const contextThreadId = a2uiContext?.threadId ?? null;
  const contextAgentId = a2uiContext?.agentId ?? null;
  const isLiveMatched = Boolean(
    bridge &&
      contextThreadId &&
      bridge.threadId === contextThreadId &&
      (!contextAgentId || bridge.agentId === contextAgentId),
  );

  // Subscribe to the live manager's version when matched so updates from the
  // right-panel chat flow into `/outcomes` cleanly.
  useManagerVersion(isLiveMatched && bridge ? bridge.runtime : null);

  // Idempotently ensure the surface exists in the live manager (covers threads
  // reopened from History before a new turn runs).
  useLayoutEffect(() => {
    if (!isLiveMatched || !bridge || !contextThreadId) return;
    bridge.runtime.manager.ingest(
      contextThreadId,
      contextAgentId ?? bridge.agentId,
      block.surface,
    );
  }, [isLiveMatched, bridge, contextThreadId, contextAgentId, block.surface]);

  const liveSurface =
    isLiveMatched && bridge && contextThreadId
      ? (bridge.runtime.manager.getSurface(contextThreadId, block.surface.surfaceId) ??
        bridge.runtime.manager.getFailedSurface(contextThreadId, block.surface.surfaceId))
      : undefined;

  // Isolated local fallback manager (used in Snapshot mode or before the first
  // live ingest commits). Scoped strictly to `block.surface` so theme switches
  // or unrelated re-renders never discard local state.
  const local = useMemo(() => {
    const ui = resolveCatalogForSurface(block.surface.catalogId);
    const manager = new GenerativeUISurfaceManager(ui);
    manager.ingest("outcome", undefined, block.surface);
    const surface =
      manager.getSurface("outcome", block.surface.surfaceId) ??
      manager.getFailedSurface("outcome", block.surface.surfaceId);
    const dispatcher = createGenerativeUIDispatcher({
      getDeclared: () => ui.functions,
    });
    return { ui, manager, surface, dispatcher };
  }, [block.surface]);

  // Mount local Nango functions (`copyToClipboard`, etc.) for Snapshot / Artifact mode.
  useEffect(() => registerNangoA2UiFunctions(local.dispatcher), [local.dispatcher]);

  const isLiveActive = Boolean(isLiveMatched && bridge && liveSurface);

  const runtime = useMemo<GenerativeUIRuntime>(() => {
    if (isLiveActive && bridge) {
      return {
        ...bridge.runtime,
        theme: NANGO_A2UI_THEME,
        errorFallback: renderErrorFallback,
        forwardEvent: async (event, targetAgentId) => {
          const sidebar = useSidebarStore.getState();
          if (!sidebar.rightPanelOpen) {
            sidebar.setRightPanelOpen(true);
          }
          if (sidebar.rightTab !== "chat") {
            sidebar.setRightTab("chat");
          }
          const result = await bridge.runtime.forwardEvent(
            event,
            targetAgentId ?? bridge.agentId,
          );
          if (!result.ok) {
            if (result.error.code === "agent_busy") {
              toast.info("Agent is currently running — please wait a moment.");
            } else {
              toast.error(result.error.message || "Failed to send action to agent.");
            }
          }
          return result;
        },
      };
    }

    return {
      manager: local.manager,
      dispatcher: local.dispatcher,
      ui: local.ui,
      transport: "tool",
      config: { ui: local.ui, theme: NANGO_A2UI_THEME },
      theme: NANGO_A2UI_THEME,
      errorFallback: renderErrorFallback,
      forwardEvent: async () => {
        toast.info(
          "This panel is a read-only snapshot. Return to the active chat to interact with the agent.",
        );
        return {
          ok: false,
          error: new GenerativeUIError(
            "handler_failed",
            "Outcomes and saved artifacts are read-only.",
          ),
        };
      },
      reportError: (info) => {
        console.warn("[A2uiBlockRenderer]", info);
      },
    };
  }, [isLiveActive, bridge, local]);

  const surface = isLiveActive ? liveSurface : local.surface;

  const hasAgentActions = useMemo(
    () => surfaceHasAgentActions(block.surface),
    [block.surface],
  );

  if (!surface || surface.failed) {
    return (
      <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
        Unable to render A2UI surface ({block.surface.surfaceId}).
      </div>
    );
  }

  const rejectedItems = [
    ...block.surface.rejected.map((item) => ({ source: "server" as const, ...item })),
    ...surface.clientRejected.map((item) => ({ source: "client" as const, ...item })),
  ];
  const heightClass = size === "large" ? "max-h-[720px]" : "max-h-[420px]";

  return (
    <div className={`${heightClass} w-full flex flex-col overflow-y-auto space-y-2`}>
      {hasAgentActions ? (
        <div className="flex items-center justify-end">
          <span
            data-testid={isLiveActive ? "a2ui-mode-live" : "a2ui-mode-snapshot"}
            className={
              isLiveActive
                ? "inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
                : "inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
            }
            title={
              isLiveActive
                ? "Connected to the active chat — actions and form submissions will be sent to the agent"
                : "Read-only snapshot — agent actions are disabled outside the active chat"
            }
          >
            <span
              className={
                isLiveActive
                  ? "h-1.5 w-1.5 rounded-full bg-emerald-500"
                  : "h-1.5 w-1.5 rounded-full bg-muted-foreground/60"
              }
              aria-hidden
            />
            {isLiveActive ? "Live" : "Snapshot"}
          </span>
        </div>
      ) : null}
      {rejectedItems.length > 0 ? (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 text-xs text-amber-700 dark:text-amber-300">
          <button
            type="button"
            aria-expanded={rejectedOpen}
            onClick={() => setRejectedOpen((prev) => !prev)}
            className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left"
          >
            {rejectedOpen ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
            )}
            <span className="min-w-0 flex-1 truncate">
              {rejectedItems.length} UI update(s) could not be rendered
              {!rejectedOpen && rejectedItems[0]?.reason
                ? `: ${rejectedItems[0].reason}`
                : ""}
            </span>
          </button>
          {rejectedOpen ? (
            <ul className="max-h-36 space-y-1 overflow-y-auto border-t border-amber-500/30 px-2.5 py-1.5 font-mono text-[11px]">
              {rejectedItems.map((item, i) => (
                <li key={`${item.source}-${item.index}-${i}`} className="break-words">
                  <span className="opacity-70">
                    #{item.index} ({item.source}):
                  </span>{" "}
                  {item.reason}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      <GenerativeUIHostContext.Provider value={host}>
        <GenerativeUIRuntimeContext.Provider value={runtime}>
          <SurfaceView surface={surface} />
        </GenerativeUIRuntimeContext.Provider>
      </GenerativeUIHostContext.Provider>
    </div>
  );
}
