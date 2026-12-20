import { Bot, BookOpen, ListTodo, Plug, Users } from "lucide-react";
import { useWorkbenchStore, type NavSection } from "../store/workbench";

const ITEMS: Array<{ id: NavSection; label: string; icon: typeof ListTodo }> = [
  { id: "tasks", label: "Tasks & Approvals", icon: ListTodo },
  { id: "agents", label: "Agents", icon: Bot },
  { id: "teams", label: "Teams", icon: Users },
  { id: "skills", label: "Skills", icon: BookOpen },
  { id: "mcp", label: "MCP Servers", icon: Plug },
];

export function LeftRail({ pendingApprovals }: { pendingApprovals: number }) {
  const { activeSection, leftOpen, setSection } = useWorkbenchStore();

  return (
    <nav className="flex w-12 flex-shrink-0 flex-col items-center gap-1 border-r border-border bg-background py-2">
      {ITEMS.map(({ id, label, icon: Icon }) => {
        const active = leftOpen && activeSection === id;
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
            <Icon className="h-4 w-4" />
            {id === "tasks" && pendingApprovals > 0 && (
              <span className="absolute top-1 right-1 h-2 w-2 rounded-full bg-amber-500" />
            )}
          </button>
        );
      })}
    </nav>
  );
}
