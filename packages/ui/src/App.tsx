import { useEffect, useState } from "react";
import { CenterPanel } from "./components/CenterPanel";
import { ChatPanel } from "./components/ChatPanel";
import { Header } from "./components/Header";
import { LeftPanel } from "./components/LeftPanel";
import { LeftRail } from "./components/LeftRail";
import { LoginPage } from "./components/LoginPage";
import { useNangoChat } from "./hooks/useNangoChat";
import { api } from "./lib/api";
import { useWorkbenchStore } from "./store/workbench";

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

  const { leftOpen, rightOpen, board, refreshWorkspace, refreshBoard } = useWorkbenchStore();

  useEffect(() => {
    let active = true;
    api
      .authStatus()
      .then((status) => {
        if (!active) return;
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
    if (!authState.authenticated) return;
    void refreshWorkspace();
    void refreshBoard();
  }, [authState.authenticated, refreshWorkspace, refreshBoard]);

  const chat = useNangoChat({
    enabled: authState.authenticated,
    onBoardChange: () => void refreshBoard(),
    onWorkspaceUpdated: () => void refreshWorkspace(),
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
        onAuthenticated={(displayName) =>
          setAuthState({ loading: false, initialized: true, authenticated: true, displayName })
        }
      />
    );
  }

  const pendingApprovals = board.reduce((sum, item) => sum + item.pendingInteractions.length, 0);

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
        {leftOpen && <LeftPanel />}
        <CenterPanel
          onApprove={(id, approved) => void chat.resolveInteraction(id, approved)}
          onCancelTask={(id) => void chat.cancelTask(id)}
          onRetryTask={(id) => void chat.retryTask(id)}
        />
        {rightOpen && (
          <ChatPanel
            connected={chat.connected}
            activeAgentId={chat.activeAgentId}
            running={chat.running}
            items={chat.items}
            onSend={(text, strategy) => void chat.sendMessage(text, strategy)}
            onResolveInteraction={(id, approved) => void chat.resolveInteraction(id, approved)}
            onNewSession={() => void chat.newSession()}
          />
        )}
      </div>
    </div>
  );
}
