import type { ComponentType } from "react";
import {
  Archive,
  BicepsFlexed,
  BookOpen,
  Bot,
  CalendarClock,
  Database,
  KeyRound,
  LayoutGrid,
  ListTodo,
  ScrollText,
  Settings,
  ShieldCheck,
  Terminal,
  UserCog,
  Users,
} from "lucide-react";
import { FULLSCREEN_SECTIONS } from "../lib/router";
import { useCanvasStore } from "../store/canvas";
import { useWorkbenchStore, type NavSection } from "../store/workbench";
import { McpIcon } from "./icons/McpIcon";

type NavIcon = ComponentType<{ className?: string }>;

const TOP_ITEMS: Array<{ id: NavSection; label: string; icon: NavIcon }> = [
  { id: "canvas", label: "Canvas", icon: LayoutGrid },
  { id: "artifacts", label: "Artifacts", icon: Archive },
  { id: "tasks", label: "Tasks & Approvals", icon: ListTodo },
  { id: "schedules", label: "Schedules", icon: CalendarClock },
  { id: "agents", label: "Agents", icon: Bot },
  { id: "teams", label: "Teams", icon: Users },
  { id: "mcp", label: "MCP Servers", icon: McpIcon },
  { id: "skills", label: "Skills", icon: BicepsFlexed },
  { id: "kb", label: "Knowledge", icon: BookOpen },
  { id: "ssh", label: "SSH Hosts", icon: Terminal },
  { id: "datasources", label: "Data Sources", icon: Database },
];

const BOTTOM_ITEMS: Array<{ id: NavSection; label: string; icon: NavIcon; adminOnly?: boolean }> = [
  { id: "credentials", label: "Credentials", icon: KeyRound },
  { id: "users", label: "Users", icon: UserCog, adminOnly: true },
  { id: "audit", label: "Audit", icon: ScrollText, adminOnly: true },
  { id: "guardrails", label: "Guardrails", icon: ShieldCheck },
  { id: "settings", label: "Settings", icon: Settings },
];

export function LeftRail({ pendingApprovals }: { pendingApprovals: number }) {
  const { activeSection, leftOpen, setSection, currentUser } = useWorkbenchStore();
  const canvasCount = useCanvasStore((s) => s.items.length);
  const isAdmin = currentUser?.role === "admin";
  const bottomItems = BOTTOM_ITEMS.filter((item) => !item.adminOnly || isAdmin);

  const renderItem = ({ id, label, icon: Icon }: (typeof TOP_ITEMS)[number]) => {
    const isFullView = FULLSCREEN_SECTIONS.has(id);
    const active = isFullView ? activeSection === id : leftOpen && activeSection === id;
    return (
      <button
        key={id}
        type="button"
        title={label}
        onClick={() => setSection(id)}
        className={`relative flex h-9 w-9 items-center justify-center rounded-lg transition ${
          active
            ? "bg-accent text-foreground"
            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
        }`}
      >
        <Icon className="h-5 w-5" />
        {id === "canvas" && canvasCount > 0 && (
          <span className="absolute top-0.5 right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-indigo-500 px-1 font-mono text-[9px] font-semibold text-white">
            {canvasCount}
          </span>
        )}
        {id === "tasks" && pendingApprovals > 0 && (
          <span className="absolute top-1 right-1 h-2 w-2 rounded-full bg-amber-500" />
        )}
      </button>
    );
  };

  return (
    <nav className="flex w-12 flex-shrink-0 flex-col items-center justify-between border-r border-border bg-background py-2">
      <div className="flex flex-col items-center gap-1">{TOP_ITEMS.map(renderItem)}</div>
      <div className="flex flex-col items-center gap-1 border-t border-border pt-2">
        {bottomItems.map(renderItem)}
      </div>
    </nav>
  );
}
