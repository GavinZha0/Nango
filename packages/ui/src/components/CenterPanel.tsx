import { Crown, Fan, FlaskConical, MessageSquareMore, TrendingUp } from "lucide-react";
import { useWorkbenchStore } from "../store/workbench";
import { AuditView } from "./AuditView";
import { BuiltinAgentEditor } from "./agents/BuiltinAgentEditor";
import { ExternalAgentInspector } from "./agents/ExternalAgentInspector";
import { ArtifactsView } from "./artifacts/ArtifactsView";
import { CanvasPanel } from "./canvas/CanvasPanel";
import { CodeflowsView } from "./codeflows/CodeflowsView";
import { CredentialsView } from "./CredentialsView";
import { DataSourceEditor } from "./datasource/DataSourceEditor";
import { GuardrailsView } from "./guardrails/GuardrailsView";
import { KbEditor } from "./kb/KbEditor";
import { McpInspector } from "./mcp/McpInspector";
import { ProfileView } from "./ProfileView";
import { ScheduleEditor } from "./schedules/ScheduleEditor";
import { SettingsView } from "./SettingsView";
import { SkillEditor } from "./skills/SkillEditor";
import { SshHostEditor } from "./ssh/SshHostEditor";
import { TaskDetail } from "./tasks/TaskDetail";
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

  if (activeSection === "canvas") return <CanvasPanel />;
  if (activeSection === "artifacts") return <ArtifactsView />;
  if (activeSection === "codeflows") return <CodeflowsView />;
  if (activeSection === "credentials") return <CredentialsView />;
  if (activeSection === "users") return <UsersView />;
  if (activeSection === "audit") return <AuditView />;
  if (activeSection === "profile") return <ProfileView />;
  if (activeSection === "guardrails") return <GuardrailsView />;
  if (activeSection === "settings") return <SettingsView />;

  // Task detail view
  if (activeSection === "tasks" && selectedId) {
    const item = board.find((b) => b.task.id === selectedId);
    if (item) {
      return (
        <TaskDetail
          item={item}
          board={board}
          onApprove={onApprove}
          onCancelTask={onCancelTask}
          onRetryTask={onRetryTask}
        />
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
