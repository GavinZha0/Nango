import { useEffect, useRef, useState } from "react";
import { BotMessageSquare, LogOut, Moon, Sun, UserRound, WifiOff } from "lucide-react";
import { useWorkbenchStore } from "../store/workbench";
import { NotificationBell } from "./NotificationBell";

interface HeaderProps {
  connected: boolean;
  displayName?: string;
  pendingApprovals: number;
  onLogout: () => void;
}

export function Header({ connected, displayName, pendingApprovals, onLogout }: HeaderProps) {
  const { theme, rightOpen, toggleTheme, toggleRight, navigate } = useWorkbenchStore();
  const initial = displayName?.[0]?.toUpperCase() ?? "U";
  const [showDisconnected, setShowDisconnected] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const userMenuRef = useRef<HTMLDivElement>(null);

  // Delay disconnect banner so normal page refresh handshakes (~20ms) never flash an alert.
  useEffect(() => {
    if (connected) {
      const clear = setTimeout(() => setShowDisconnected(false), 0);
      return () => clearTimeout(clear);
    }
    const timer = setTimeout(() => setShowDisconnected(true), 600);
    return () => clearTimeout(timer);
  }, [connected]);

  useEffect(() => {
    if (!userMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setUserMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setUserMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [userMenuOpen]);

  return (
    <header className="flex h-12 flex-shrink-0 items-center justify-between border-b border-border bg-background px-3">
      <a
        href="/"
        onClick={(e) => {
          e.preventDefault();
          navigate("/");
        }}
        className="flex items-center gap-2.5 rounded-md py-1 pr-1.5 transition hover:opacity-85"
      >
        <img src="/logo.png" alt="Nango" className="h-7 w-7 rounded-full ring-1 ring-border" />
        <span className="text-sm font-semibold tracking-tight">Nango</span>
      </a>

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

        <NotificationBell />
        <button
          type="button"
          onClick={toggleTheme}
          title="Theme"
          className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </button>
        <button
          type="button"
          onClick={toggleRight}
          title="Chat panel"
          aria-pressed={rightOpen}
          className={`rounded-md p-1.5 transition ${
            rightOpen
              ? "bg-amber-100 text-amber-700 hover:bg-amber-200/80 dark:bg-amber-400/20 dark:text-amber-300 dark:hover:bg-amber-400/30"
              : "text-muted-foreground hover:bg-accent hover:text-foreground"
          }`}
        >
          <BotMessageSquare className="h-4 w-4" />
        </button>
        <div ref={userMenuRef} className="relative ml-1">
          <button
            type="button"
            onClick={() => setUserMenuOpen((v) => !v)}
            aria-expanded={userMenuOpen}
            aria-haspopup="menu"
            className="flex items-center gap-1.5 rounded-md px-1.5 py-1 transition hover:bg-accent"
          >
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-accent text-xs font-semibold text-accent-foreground">
              {initial}
            </span>
            {displayName && (
              <span className="hidden text-xs font-medium text-muted-foreground sm:inline">
                {displayName}
              </span>
            )}
          </button>

          {userMenuOpen && (
            <div
              role="menu"
              className="absolute right-0 top-full z-50 mt-1 min-w-[160px] rounded-lg border border-border bg-background p-1 shadow-lg"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setUserMenuOpen(false);
                  navigate("/profile");
                }}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <UserRound className="h-3.5 w-3.5" />
                <span>User Profile</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setUserMenuOpen(false);
                  onLogout();
                }}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>Sign out</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
