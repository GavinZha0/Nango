import { Check, Download, RotateCcw, ShieldAlert, X } from "lucide-react";
import { useWorkbenchStore } from "../store/workbench";

interface CenterPanelProps {
  onApprove: (interactionId: string, approved: boolean) => void;
  onCancelTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => void;
}

export function CenterPanel({ onApprove, onCancelTask, onRetryTask }: CenterPanelProps) {
  const { activeSection, selectedId, workspace, board } = useWorkbenchStore();

  // Task detail view
  if (activeSection === "tasks" && selectedId) {
    const item = board.find((b) => b.task.id === selectedId);
    if (item) {
      const { task, runs, pendingInteractions } = item;
      const totalTokens = runs.reduce((sum, r) => sum + (r.usage?.totalTokens ?? 0), 0);
      const canCancel =
        task.status === "queued" ||
        task.status === "running" ||
        task.status === "waiting_interaction" ||
        task.status === "sleeping";
      const canRetry = task.status === "failed" || task.status === "cancelled";

      return (
        <main className="flex-1 overflow-y-auto p-6">
          <div className="mx-auto max-w-3xl space-y-5">
            <div className="flex items-start justify-between gap-4 border-b border-border pb-4">
              <div>
                <h1 className="text-lg font-semibold">{task.title}</h1>
                <p className="mt-1 text-xs text-muted-foreground">
                  {task.status} · strategy: {task.strategy} · runs: {runs.length} · tokens:{" "}
                  {totalTokens}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {canCancel && (
                  <button
                    type="button"
                    onClick={() => onCancelTask(task.id)}
                    className="rounded-md border border-border px-2.5 py-1 text-xs hover:bg-accent"
                  >
                    Cancel
                  </button>
                )}
                {canRetry && (
                  <button
                    type="button"
                    onClick={() => onRetryTask(task.id)}
                    className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-accent"
                  >
                    <RotateCcw className="h-3 w-3" /> Retry
                  </button>
                )}
                <a
                  href={`/api/sessions/${encodeURIComponent(task.sessionId)}/export`}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-accent"
                >
                  <Download className="h-3 w-3" /> Export
                </a>
              </div>
            </div>

            <section className="rounded-lg border border-border bg-card p-4">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Goal
              </h2>
              <p className="mt-1.5 whitespace-pre-wrap text-sm">{task.goal}</p>
            </section>

            {pendingInteractions.length > 0 && (
              <section className="space-y-3">
                {pendingInteractions.map((int) => (
                  <div
                    key={int.id}
                    className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4"
                  >
                    <div className="flex items-center gap-2 text-sm font-medium text-amber-400">
                      <ShieldAlert className="h-4 w-4" />
                      <span>{int.title}</span>
                      <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px]">
                        {int.kind}
                      </span>
                    </div>
                    <pre className="mt-2 max-h-48 overflow-auto rounded bg-background/60 p-2.5 font-mono text-xs">
                      {JSON.stringify(int.payload, null, 2)}
                    </pre>
                    <div className="mt-3 flex gap-2">
                      <button
                        type="button"
                        onClick={() => onApprove(int.id, true)}
                        className="flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
                      >
                        <Check className="h-3.5 w-3.5" /> Approve
                      </button>
                      <button
                        type="button"
                        onClick={() => onApprove(int.id, false)}
                        className="flex items-center gap-1 rounded-md bg-red-600/80 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500"
                      >
                        <X className="h-3.5 w-3.5" /> Reject
                      </button>
                    </div>
                  </div>
                ))}
              </section>
            )}

            {task.plan && task.plan.length > 0 && (
              <section className="rounded-lg border border-border bg-card p-4">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Plan
                </h2>
                <ul className="mt-2 space-y-1.5">
                  {task.plan.map((s) => (
                    <li key={s.id} className="flex items-center justify-between text-xs">
                      <span>{s.title}</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                        {s.status}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {task.outcomeSummary && (
              <section className="rounded-lg border border-border bg-card p-4">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Outcome
                </h2>
                <p className="mt-1.5 whitespace-pre-wrap text-sm">{task.outcomeSummary}</p>
              </section>
            )}

            {task.error && (
              <section className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-xs text-destructive">
                {task.error}
              </section>
            )}
          </div>
        </main>
      );
    }
  }

  // Workspace asset inspector (Agent / Team / Skill / MCP)
  if (selectedId && workspace) {
    const asset =
      activeSection === "agents"
        ? workspace.agents.find((a) => a.id === selectedId)
        : activeSection === "teams"
          ? workspace.teams.find((t) => t.id === selectedId)
          : activeSection === "skills"
            ? workspace.skills.find((s) => s.id === selectedId)
            : activeSection === "mcp"
              ? workspace.mcpServers.find((m) => m.id === selectedId)
              : undefined;

    if (asset) {
      return (
        <main className="flex-1 overflow-y-auto p-6">
          <div className="mx-auto max-w-3xl space-y-4">
            <h1 className="text-lg font-semibold">{"name" in asset ? asset.name : asset.id}</h1>
            <pre className="overflow-auto rounded-lg border border-border bg-card p-4 font-mono text-xs leading-relaxed">
              {JSON.stringify(asset, null, 2)}
            </pre>
          </div>
        </main>
      );
    }
  }

  // Default welcome canvas
  const pendingCount = board.reduce((s, b) => s + b.pendingInteractions.length, 0);
  return (
    <main className="flex flex-1 flex-col items-center justify-center p-8 text-center">
      <img src="/logo.png" alt="Nango" className="h-16 w-16 rounded-full ring-2 ring-border" />
      <h1 className="mt-4 text-xl font-semibold">Nango Workbench</h1>
      <p className="mt-1 max-w-md text-sm text-muted-foreground">
        Local-first personal AI engineering workbench. Select a task or workspace asset on the left,
        or start chatting on the right.
      </p>
      <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[
          { label: "Tasks", value: board.length },
          { label: "Approvals", value: pendingCount },
          { label: "Agents", value: workspace?.agents.length ?? 0 },
          { label: "Skills", value: workspace?.skills.length ?? 0 },
        ].map((stat) => (
          <div key={stat.label} className="rounded-lg border border-border bg-card px-5 py-3">
            <div className="text-lg font-semibold">{stat.value}</div>
            <div className="text-xs text-muted-foreground">{stat.label}</div>
          </div>
        ))}
      </div>
      {workspace && (
        <p className="mt-6 font-mono text-[11px] text-muted-foreground">{workspace.rootDir}</p>
      )}
    </main>
  );
}
