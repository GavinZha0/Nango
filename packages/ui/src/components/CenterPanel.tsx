import {
  Check,
  Crown,
  Download,
  Fan,
  FlaskConical,
  MessageSquareMore,
  RotateCcw,
  ShieldAlert,
  TrendingUp,
  X,
} from "lucide-react";
import { useWorkbenchStore } from "../store/workbench";
import { AuditView } from "./AuditView";
import { BuiltinAgentEditor } from "./agents/BuiltinAgentEditor";
import { ExternalAgentInspector } from "./agents/ExternalAgentInspector";
import { CredentialsView } from "./CredentialsView";
import { DataSourceEditor } from "./datasource/DataSourceEditor";
import { GuardrailsView } from "./guardrails/GuardrailsView";
import { KbEditor } from "./kb/KbEditor";
import { McpInspector } from "./mcp/McpInspector";
import { MemoryView } from "./MemoryView";
import { ProfileView } from "./ProfileView";
import { ScheduleEditor } from "./schedules/ScheduleEditor";
import { SettingsView } from "./SettingsView";
import { SkillEditor } from "./skills/SkillEditor";
import { SshHostEditor } from "./ssh/SshHostEditor";
import { UsersView } from "./UsersView";

interface CenterPanelProps {
  onApprove: (interactionId: string, approved: boolean) => void;
  onCancelTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => void;
}

export function CenterPanel({ onApprove, onCancelTask, onRetryTask }: CenterPanelProps) {
  const {
    activeSection,
    selectedId,
    workspace,
    board,
    schedules,
    externalAgents,
    setMcpServerHealth,
  } = useWorkbenchStore();

  if (activeSection === "credentials") return <CredentialsView />;
  if (activeSection === "users") return <UsersView />;
  if (activeSection === "audit") return <AuditView />;
  if (activeSection === "profile") return <ProfileView />;
  if (activeSection === "guardrails") return <GuardrailsView />;
  if (activeSection === "settings") return <SettingsView />;
  if (activeSection === "memory") return <MemoryView />;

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

  // Co-editable Agent / Skill / KB / Schedule / MCP editor
  if (
    selectedId &&
    (activeSection === "agents" ||
      activeSection === "skills" ||
      activeSection === "kb" ||
      activeSection === "schedules" ||
      activeSection === "ssh" ||
      activeSection === "datasources" ||
      activeSection === "mcp")
  ) {
    if (activeSection === "agents") {
      if (selectedId.startsWith("ext:")) {
        const ext = externalAgents.find((a) => a.key === selectedId);
        if (ext) {
          return <ExternalAgentInspector key={ext.key} agent={ext} />;
        }
        return (
          <main className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
            External agent not discovered yet. Refresh the External tab to load its metadata.
          </main>
        );
      }
      const isNew = selectedId === "__new__";
      if (!isNew && !workspace) {
        return (
          <main className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
            Loading agent…
          </main>
        );
      }
      const existing = isNew ? undefined : workspace?.agents.find((a) => a.id === selectedId);
      const baseline = existing
        ? { ...existing }
        : {
            name: isNew ? "" : selectedId,
            icon: undefined,
            role: "specialist",
            strategy: "react",
            maxSteps: 30,
            toolTimeoutSec: 60,
            approvalMode: "auto",
            allowWrites: false,
            toolDiscoveryMode: "direct",
            mcpServers: [],
            toolGroups: [],
            skills: [],
            systemPrompt: "",
          };
      return (
        <BuiltinAgentEditor
          key={`agent:${selectedId}`}
          agentId={selectedId}
          baseline={baseline}
          isNew={isNew || !existing}
        />
      );
    }
    if (activeSection === "skills") {
      if (selectedId === "__new__") {
        return <SkillEditor key="skill:__new__" />;
      }
      const existing = workspace?.skills.find((s) => s.id === selectedId);
      return <SkillEditor key={`skill:${selectedId}`} skillId={selectedId} skill={existing} />;
    }
    if (activeSection === "kb") {
      if (selectedId === "__new__") {
        return <KbEditor key="kb:__new__" />;
      }
      const existing = workspace?.kbs.find((k) => k.id === selectedId);
      return <KbEditor key={`kb:${selectedId}`} kbId={selectedId} kb={existing} />;
    }
    if (activeSection === "schedules") {
      if (selectedId === "__new__") {
        return (
          <ScheduleEditor
            key="schedule:__new__"
            onCancelTask={onCancelTask}
            onRetryTask={onRetryTask}
          />
        );
      }
      const existing = schedules.find((s) => s.id === selectedId);
      if (!existing) {
        const missing = workspace && !workspace.schedules.some((s) => s.id === selectedId);
        return (
          <main className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
            {missing ? "Schedule not found." : "Loading schedule…"}
          </main>
        );
      }
      return (
        <ScheduleEditor
          key={`schedule:${existing.id}`}
          scheduleId={existing.id}
          schedule={existing}
          onCancelTask={onCancelTask}
          onRetryTask={onRetryTask}
        />
      );
    }
    if (activeSection === "ssh") {
      if (selectedId === "__new__") {
        return <SshHostEditor key="ssh:__new__" />;
      }
      if (!workspace) {
        return (
          <main className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
            Loading SSH host…
          </main>
        );
      }
      const existing = workspace.sshHosts.find((h) => h.id === selectedId);
      if (!existing) {
        return (
          <main className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
            SSH host not found.
          </main>
        );
      }
      return <SshHostEditor key={`ssh:${existing.id}`} hostId={existing.id} host={existing} />;
    }
    if (activeSection === "datasources") {
      if (selectedId === "__new__") {
        return <DataSourceEditor key="ds:__new__" />;
      }
      if (!workspace) {
        return (
          <main className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
            Loading data source…
          </main>
        );
      }
      const existing = workspace.dataSources.find((s) => s.id === selectedId);
      if (!existing) {
        return (
          <main className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
            Data source not found.
          </main>
        );
      }
      return (
        <DataSourceEditor key={`ds:${existing.id}`} sourceId={existing.id} source={existing} />
      );
    }
    if (selectedId.startsWith("group:")) {
      const groupId = selectedId.slice("group:".length);
      const group = workspace?.toolGroups.find((g) => g.id === groupId);
      if (group) {
        return <McpInspector key={`mcp-group:${group.id}`} group={group} />;
      }
      return null;
    }
    const existing = workspace?.mcpServers.find((m) => m.id === selectedId);
    if (existing) {
      return (
        <McpInspector
          key={`mcp:${existing.id}`}
          server={existing}
          onHealthUpdated={setMcpServerHealth}
        />
      );
    }
    return null;
  }

  // Team read-only inspector
  if (selectedId && activeSection === "teams" && workspace) {
    const team = workspace.teams.find((t) => t.id === selectedId);
    if (team) {
      return (
        <main className="flex-1 overflow-y-auto p-6">
          <div className="mx-auto max-w-3xl space-y-4">
            <h1 className="text-lg font-semibold">{team.name}</h1>
            <pre className="overflow-auto rounded-lg border border-border bg-card p-4 font-mono text-xs leading-relaxed">
              {JSON.stringify(team, null, 2)}
            </pre>
          </div>
        </main>
      );
    }
  }

  // Default welcome canvas — mirrors Nango v1 WelcomePage
  return (
    <main className="flex min-w-0 flex-1 flex-col items-center justify-center gap-6 overflow-y-auto p-8 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-primary/10">
        <Crown className="h-8 w-8 text-primary" />
      </div>

      <div className="max-w-md space-y-2">
        <h1 className="text-2xl font-bold tracking-tight">Welcome to Nango</h1>
      </div>

      <div className="mt-4 grid w-full max-w-2xl grid-cols-1 gap-4 sm:grid-cols-2">
        {[
          {
            icon: MessageSquareMore,
            title: "AI Chat",
            desc: "Talk to Nango and specialist agents. They call tools, delegate, and ask before acting",
          },
          {
            icon: TrendingUp,
            title: "Data Analysis",
            desc: "Connect a database, ask in plain language, and get charts backed by governed SQL",
          },
          {
            icon: FlaskConical,
            title: "Automation",
            desc: "Test agents and tools with deterministic assertions, LLM review, and real-browser regression",
          },
          {
            icon: Fan,
            title: "Artifacts",
            desc: "Save results as reusable artifacts; workflow-backed ones refresh without AI",
          },
        ].map(({ icon: Icon, title, desc }) => (
          <div
            key={title}
            className="rounded-xl border border-border bg-card p-5 text-left shadow-sm"
          >
            <Icon className="mb-3 h-6 w-6 text-primary" />
            <h3 className="font-semibold">{title}</h3>
            <p className="mt-1 text-sm text-muted-foreground">{desc}</p>
          </div>
        ))}
      </div>

      <p className="mt-6 text-xs text-muted-foreground">AI-powered agentic workbench</p>
    </main>
  );
}
