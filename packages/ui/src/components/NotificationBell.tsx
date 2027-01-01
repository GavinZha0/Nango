import type { OutboxRecord } from "@nango/shared";
import { Ban, Bell, CheckCheck, CheckCircle2, ShieldAlert, XCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatRelativeTime } from "../lib/format";
import { useWorkbenchStore } from "../store/workbench";

interface NotificationPayload {
  type?: string;
  title?: string;
  summary?: string | null;
  error?: string | null;
  kind?: string;
}

function describeNotification(record: OutboxRecord) {
  const payload = (record.payload ?? {}) as NotificationPayload;
  const type = payload.type ?? "";
  const title = payload.title?.trim() || record.taskId;

  if (type === "task.completed") {
    return {
      icon: <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-emerald-500" />,
      label: "Completed",
      title,
      detail: payload.summary?.trim() || null,
    };
  }
  if (type === "task.failed") {
    return {
      icon: <XCircle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-destructive" />,
      label: "Failed",
      title,
      detail: payload.error?.trim() || null,
    };
  }
  if (type === "task.cancelled") {
    return {
      icon: <Ban className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />,
      label: "Cancelled",
      title,
      detail: null,
    };
  }
  if (type === "interaction.requested") {
    return {
      icon: <ShieldAlert className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-amber-500" />,
      label: payload.kind && payload.kind !== "approval" ? "Input needed" : "Approval needed",
      title,
      detail: null,
    };
  }
  return {
    icon: <Bell className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />,
    label: "Notification",
    title,
    detail: payload.summary?.trim() || payload.error?.trim() || null,
  };
}

export function NotificationBell() {
  const { notifications, markNotificationRead, markAllNotificationsRead, refreshBoard, navigate } =
    useWorkbenchStore();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const unreadCount = notifications.filter((n) => !n.readAt).length;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function handleSelect(item: OutboxRecord) {
    setOpen(false);
    if (!item.readAt) {
      void markNotificationRead(item.id);
    }
    void refreshBoard();
    navigate(`/tasks/${encodeURIComponent(item.taskId)}`);
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Notifications"
        aria-expanded={open}
        aria-haspopup="menu"
        title="Notifications"
        className="relative rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <Bell className="h-4 w-4" />
        {unreadCount > 0 && (
          <span
            data-testid="notification-unread-badge"
            className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-none text-destructive-foreground"
          >
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Notifications list"
          className="absolute right-0 top-full z-50 mt-1 w-80 overflow-hidden rounded-lg border border-border bg-background shadow-lg"
        >
          <div className="flex items-center justify-between border-b border-border px-3 py-2">
            <span className="text-xs font-semibold">Notifications</span>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={() => void markAllNotificationsRead()}
                className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <CheckCheck className="h-3 w-3" />
                <span>Mark all read</span>
              </button>
            )}
          </div>

          <div className="max-h-96 overflow-y-auto">
            {notifications.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                No notifications yet
              </div>
            ) : (
              <ul className="divide-y divide-border/60">
                {notifications.map((item) => {
                  const info = describeNotification(item);
                  const unread = !item.readAt;
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => handleSelect(item)}
                        className={`flex w-full items-start gap-2.5 px-3 py-2.5 text-left transition hover:bg-accent/70 ${
                          unread ? "bg-accent/30" : ""
                        }`}
                      >
                        {info.icon}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-medium text-muted-foreground">
                              {info.label}
                            </span>
                            <span className="flex-shrink-0 text-[10px] text-muted-foreground">
                              {formatRelativeTime(item.createdAt)}
                            </span>
                          </div>
                          <p className="truncate text-xs font-medium text-foreground">
                            {info.title}
                          </p>
                          {info.detail && (
                            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                              {info.detail}
                            </p>
                          )}
                        </div>
                        {unread && (
                          <span
                            aria-label="Unread"
                            className="mt-1.5 h-2 w-2 flex-shrink-0 rounded-full bg-indigo-500"
                          />
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
