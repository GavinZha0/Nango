import { useEffect, useState } from "react";
import { Lock, Moon, PanelRight, Sun, WifiOff } from "lucide-react";
import { useWorkbenchStore } from "../store/workbench";

interface HeaderProps {
  connected: boolean;
  displayName?: string;
  pendingApprovals: number;
  onLogout: () => void;
}

export function Header({ connected, displayName, pendingApprovals, onLogout }: HeaderProps) {
  const { theme, toggleTheme, toggleRight } = useWorkbenchStore();
  const initial = displayName?.[0]?.toUpperCase() ?? "U";
  const [showDisconnected, setShowDisconnected] = useState(false);

  // Delay disconnect banner so normal page refresh handshakes (~20ms) never flash an alert.
  useEffect(() => {
    if (connected) {
      const clear = setTimeout(() => setShowDisconnected(false), 0);
      return () => clearTimeout(clear);
    }
    const timer = setTimeout(() => setShowDisconnected(true), 600);
    return () => clearTimeout(timer);
  }, [connected]);

  return (
    <header className="flex h-12 flex-shrink-0 items-center justify-between border-b border-border bg-background px-3">
      <div className="flex items-center gap-2.5">
        <img src="/logo.png" alt="Nango" className="h-7 w-7 rounded-full ring-1 ring-border" />
        <span className="text-sm font-semibold tracking-tight">Nango</span>
      </div>

      {/* Center alert slot: only visible when runtime WebSocket stays disconnected */}
      <div className="flex min-w-0 flex-1 items-center justify-center px-4">
        {showDisconnected && (
          <span
            role="alert"
            className="flex items-center gap-1.5 text-xs font-medium text-destructive"
          >
            <WifiOff className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="truncate">Runtime unavailable — reconnecting…</span>
          </span>
        )}
      </div>

      <div className="flex items-center gap-1.5">
        {pendingApprovals > 0 && (
          <span className="rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-500">
            {pendingApprovals} approval{pendingApprovals > 1 ? "s" : ""}
          </span>
        )}

        <button
          type="button"
          onClick={toggleRight}
          title="Toggle chat panel"
          className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <PanelRight className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={toggleTheme}
          title="Toggle theme"
          className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </button>
        {displayName && (
          <div className="ml-1 flex items-center gap-1.5 rounded-md px-1.5 py-1">
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-accent text-xs font-semibold text-accent-foreground">
              {initial}
            </span>
            <span className="hidden text-xs font-medium text-muted-foreground sm:inline">
              {displayName}
            </span>
          </div>
        )}
        <button
          type="button"
          onClick={onLogout}
          title="Sign out"
          className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Lock className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Sign out</span>
        </button>
      </div>
    </header>
  );
}
