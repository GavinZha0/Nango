import { useEffect, useState } from "react";
import { CenterPanel } from "./components/CenterPanel";
import { ChatPanel } from "./components/ChatPanel";
import { Header } from "./components/Header";
import { LeftPanel } from "./components/LeftPanel";
import { LeftRail } from "./components/LeftRail";
import { LoginPage } from "./components/LoginPage";
import { useNangoChat } from "./hooks/useNangoChat";
import { api, setLastUsername } from "./lib/api";
import { useCoeditingStore } from "./store/coediting";
import { useWorkbenchStore } from "./store/workbench";

const LEFT_MIN_PX = 280;
const LEFT_DEFAULT_PX = 320;
const LEFT_MAX_PX = 540;
const CENTER_MIN_PX = 400;
const RIGHT_MIN_PX = 480;
const RIGHT_DEFAULT_PX = 520;
const RAIL_PX = 48;

export function App() {
  const [authState, setAuthState] = useState<{
    loading: boolean;
    initialized: boolean;
    authenticated: boolean;
    displayName?: string;
  }>({
    loading: true,
    initialized: true,
    authenticated: false,
  });
  const [leftWidth, setLeftWidth] = useState(LEFT_DEFAULT_PX);
  const [rightWidth, setRightWidth] = useState(RIGHT_DEFAULT_PX);

  const {
    activeSection,
    leftOpen,
    rightOpen,
    workspace,
    board,
    externalAgents,
    externalHealth,
    toggleRight,
    refreshWorkspace,
    refreshBoard,
    refreshSchedules,
    refreshExternalAgents,
  } = useWorkbenchStore();

  const showLeftPanel =
    leftOpen &&
    activeSection !== "credentials" &&
    activeSection !== "settings" &&
    activeSection !== "memory";

  function startResize(side: "left" | "right", startX: number) {
    const startW = side === "left" ? leftWidth : rightWidth;
    const onMove = (ev: PointerEvent) => {
      const delta = side === "left" ? ev.clientX - startX : startX - ev.clientX;
      if (side === "left") {
        const maxAllowed = Math.min(
          LEFT_MAX_PX,
          window.innerWidth - RAIL_PX - CENTER_MIN_PX - (rightOpen ? rightWidth : 0),
        );
        setLeftWidth(Math.max(LEFT_MIN_PX, Math.min(maxAllowed, startW + delta)));
      } else {
        const maxAllowed = Math.max(
          RIGHT_MIN_PX,
          window.innerWidth - RAIL_PX - CENTER_MIN_PX - (showLeftPanel ? leftWidth : 0),
        );
        setRightWidth(Math.max(RIGHT_MIN_PX, Math.min(maxAllowed, startW + delta)));
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  useEffect(() => {
    let active = true;
    api
      .authStatus()
      .then((status) => {
        if (!active) return;
        setLastUsername(status.displayName);
        setAuthState({
          loading: false,
          initialized: status.initialized,
          authenticated: status.authenticated,
          displayName: status.displayName,
        });
      })
      .catch(() => {
        if (!active) return;
        setAuthState({ loading: false, initialized: true, authenticated: false });
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const onPopState = () => useWorkbenchStore.getState().syncFromLocation();
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    if (!authState.authenticated) return;
    void refreshWorkspace();
    void refreshBoard();
    void refreshSchedules();
    void refreshExternalAgents();
  }, [
    authState.authenticated,
    refreshWorkspace,
    refreshBoard,
    refreshSchedules,
    refreshExternalAgents,
  ]);

  const chat = useNangoChat({
    enabled: authState.authenticated,
    getWorkspaceContext: () => {
      const editorCtx = useCoeditingStore.getState().workspaceContext;
      const wb = useWorkbenchStore.getState();
      const path = window.location.pathname + window.location.search;
      return editorCtx
        ? { ...editorCtx, path }
        : { view: wb.activeSection, path, resourceId: wb.selectedId };
    },
    onBoardChange: () => void refreshBoard(),
    onWorkspaceUpdated: () => void refreshWorkspace(),
    onClientTool: (name, args) => useCoeditingStore.getState().handleClientTool(name, args),
  });

  async function handleLogout() {
    await api.authLogout();
    setAuthState((s) => ({ ...s, authenticated: false }));
  }

  if (authState.loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-[#0f1117] text-sm text-white/60">
        Connecting to Nango…
      </div>
    );
  }

  if (!authState.authenticated) {
    return (
      <LoginPage
        initialized={authState.initialized}
        initialDisplayName={authState.displayName}
        onAuthenticated={(displayName) =>
          setAuthState({ loading: false, initialized: true, authenticated: true, displayName })
        }
      />
    );
  }

  const pendingApprovals = board.reduce((sum, item) => sum + item.pendingInteractions.length, 0);
  const enabledEndpointIds = new Set(
    (workspace?.externalEndpoints ?? []).filter((e) => e.enabled).map((e) => e.id),
  );
  const availableExternalAgents = externalAgents.filter(
    (a) =>
      enabledEndpointIds.has(a.endpointId) && externalHealth[a.endpointId]?.status === "connected",
  );

  return (
    <div className="flex h-screen w-full flex-col overflow-hidden bg-background text-foreground">
      <Header
        connected={chat.connected}
        displayName={authState.displayName}
        pendingApprovals={pendingApprovals}
        onLogout={() => void handleLogout()}
      />
      <div className="flex min-h-0 flex-1">
        <LeftRail pendingApprovals={pendingApprovals} />
        {showLeftPanel && (
          <>
            <LeftPanel
              width={leftWidth}
              onStartChat={(agentId) => {
                if (!rightOpen) toggleRight();
                void chat.switchAgent(agentId);
              }}
            />
            <div
              role="separator"
              aria-orientation="vertical"
              onPointerDown={(e) => startResize("left", e.clientX)}
              className="w-1 flex-shrink-0 cursor-col-resize bg-transparent transition hover:bg-indigo-500/40"
            />
          </>
        )}
        <CenterPanel
          onApprove={(id, approved) => void chat.resolveInteraction(id, { approved })}
          onCancelTask={(id) => void chat.cancelTask(id)}
          onRetryTask={(id) => void chat.retryTask(id)}
        />
        {rightOpen && (
          <>
            <div
              role="separator"
              aria-orientation="vertical"
              onPointerDown={(e) => startResize("right", e.clientX)}
              className="w-1 flex-shrink-0 cursor-col-resize bg-transparent transition hover:bg-indigo-500/40"
            />
            <ChatPanel
              width={rightWidth}
              connected={chat.connected}
              agents={workspace?.agents ?? []}
              externalAgents={availableExternalAgents}
              externalEndpoints={workspace?.externalEndpoints ?? []}
              sessions={chat.sessions}
              sessionId={chat.sessionId}
              activeAgentId={chat.activeAgentId}
              running={chat.running}
              canStop={Boolean(chat.activeTaskId)}
              items={chat.items}
              onSend={(text, strategy, approvalMode, workingDir, attachments) =>
                void chat.sendMessage(text, strategy, approvalMode, workingDir, attachments)
              }
              onStop={() => void chat.stopActiveRun()}
              onRetryTask={(taskId) => void chat.retryTask(taskId)}
              onResolveInteraction={(id, decision) => void chat.resolveInteraction(id, decision)}
              onSelectAgent={(agentId) => void chat.switchAgent(agentId)}
              onSelectSession={(id) => void chat.selectSession(id)}
              onNewSession={() => void chat.newSession(chat.activeAgentId)}
              onRefreshSessions={(agentId) => chat.refreshSessions(agentId)}
              onUpdateSession={(id, patch) => chat.updateSessionMeta(id, patch)}
              onDeleteSession={(id) => chat.deleteSession(id)}
            />
          </>
        )}
      </div>
    </div>
  );
}
