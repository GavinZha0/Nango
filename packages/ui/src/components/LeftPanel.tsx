import { useState } from "react";
import { Download, Plus, RefreshCw } from "lucide-react";
import { api } from "../lib/api";
import { FULLSCREEN_SECTIONS } from "../lib/router";
import { useWorkbenchStore } from "../store/workbench";
import { AgentPanel } from "./agents/AgentPanel";
import { DataSourceList } from "./datasource/DataSourceList";
import { KbList } from "./kb/KbList";
import { McpServerList } from "./mcp/McpServerList";
import { ScheduleList } from "./schedules/ScheduleList";
import { AssetImportDialog } from "./shared/AssetImportDialog";
import { SkillList } from "./skills/SkillList";
import { SshHostList } from "./ssh/SshHostList";
import { TaskList } from "./tasks/TaskList";

export function LeftPanel({
  width,
  onStartChat,
}: {
  width: number;
  onStartChat: (agentId: string) => void;
}) {
  const {
    activeSection,
    selectedId,
    selectItem,
    workspace,
    board,
    schedules,
    externalAgents,
    externalHealth,
    refreshWorkspace,
    refreshBoard,
    refreshSchedules,
    discoverAllMcp,
    discoverExternalAgents,
  } = useWorkbenchStore();
  const [showMcpAddDialog, setShowMcpAddDialog] = useState(false);
  const [importDialogKind, setImportDialogKind] = useState<"skill" | "kb" | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  if (FULLSCREEN_SECTIONS.has(activeSection)) {
    return null;
  }

  const canCreate =
    activeSection === "skills" ||
    activeSection === "kb" ||
    activeSection === "mcp" ||
    activeSection === "schedules" ||
    activeSection === "ssh" ||
    activeSection === "datasources";

  async function handleRefresh() {
    setRefreshing(true);
    try {
      if (activeSection === "tasks") {
        await refreshBoard();
      } else if (activeSection === "mcp") {
        await api.reloadWorkspace();
        await refreshWorkspace();
        await discoverAllMcp();
      } else if (activeSection === "schedules") {
        await api.reloadWorkspace();
        await refreshWorkspace();
        await refreshSchedules();
      } else {
        await api.reloadWorkspace();
        await refreshWorkspace();
      }
    } finally {
      setRefreshing(false);
    }
  }

  if (activeSection === "agents") {
    return (
      <aside
        style={{ width }}
        className="flex flex-shrink-0 flex-col border-r border-border bg-panel"
      >
        <AgentPanel
          agents={workspace?.agents ?? []}
          endpoints={workspace?.externalEndpoints ?? []}
          externalAgents={externalAgents}
          externalHealth={externalHealth}
          selectedId={selectedId}
          refreshing={refreshing}
          onSelect={(id) => selectItem(id)}
          onStartChat={onStartChat}
          onRefreshBuiltin={() => void handleRefresh()}
          onDiscoverExternal={(endpointId) => discoverExternalAgents(endpointId)}
          onEndpointsChanged={async (savedId) => {
            await refreshWorkspace();
            await discoverExternalAgents(savedId);
          }}
        />
      </aside>
    );
  }

  return (
    <aside
      style={{ width }}
      className="flex flex-shrink-0 flex-col border-r border-border bg-panel"
    >
      <div className="flex h-10 items-center justify-between border-b border-border px-3">
        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {activeSection}
        </span>
        <div className="flex items-center gap-1">
          {(activeSection === "skills" || activeSection === "kb") && (
            <button
              type="button"
              onClick={() => {
                setImportDialogKind(activeSection === "skills" ? "skill" : "kb");
              }}
              title={activeSection === "skills" ? "Import Skill" : "Import Knowledge Base"}
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Download className="h-3.5 w-3.5" />
            </button>
          )}
          {canCreate && (
            <button
              type="button"
              onClick={() => {
                if (activeSection === "mcp") setShowMcpAddDialog(true);
                else if (
                  activeSection === "skills" ||
                  activeSection === "kb" ||
                  activeSection === "schedules" ||
                  activeSection === "ssh" ||
                  activeSection === "datasources"
                )
                  selectItem("__new__");
              }}
              title={
                activeSection === "mcp"
                  ? "Add MCP Server"
                  : activeSection === "kb"
                    ? "New Knowledge Base"
                    : activeSection === "schedules"
                      ? "New Schedule"
                      : activeSection === "ssh"
                        ? "New SSH Host"
                        : activeSection === "datasources"
                          ? "New Data Source"
                          : `New ${activeSection.slice(0, -1)}`
              }
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            title="Refresh"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        {activeSection === "tasks" && (
          <TaskList board={board} selectedId={selectedId} onSelect={(id) => selectItem(id)} />
        )}

        {activeSection === "teams" &&
          (workspace?.teams.length ? (
            workspace.teams.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => selectItem(t.id)}
                className={`w-full rounded-lg px-2.5 py-2 text-left text-xs transition ${
                  selectedId === t.id ? "bg-accent" : "hover:bg-accent/50"
                }`}
              >
                <div className="font-medium">{t.name}</div>
                <div className="truncate text-[11px] text-muted-foreground">
                  {t.mode} · lead: {t.leadAgentId}
                </div>
              </button>
            ))
          ) : (
            <p className="px-2 py-6 text-center text-xs text-muted-foreground">
              No teams in ~/Nango/space/teams/
            </p>
          ))}

        {activeSection === "skills" && (
          <SkillList
            skills={workspace?.skills ?? []}
            selectedId={selectedId}
            onSelect={(id) => selectItem(id)}
          />
        )}

        {activeSection === "kb" && (
          <KbList
            kbs={workspace?.kbs ?? []}
            selectedId={selectedId}
            onSelect={(id) => selectItem(id)}
          />
        )}

        {activeSection === "mcp" && (
          <McpServerList
            servers={workspace?.mcpServers ?? []}
            toolGroups={workspace?.toolGroups ?? []}
            selectedId={selectedId}
            showAddDialog={showMcpAddDialog}
            onCloseAddDialog={() => setShowMcpAddDialog(false)}
            onSelect={(id) => selectItem(id)}
            onChanged={refreshWorkspace}
          />
        )}

        {activeSection === "schedules" && (
          <ScheduleList
            schedules={schedules}
            selectedId={selectedId}
            onSelect={(id) => selectItem(id)}
          />
        )}

        {activeSection === "ssh" && (
          <SshHostList
            hosts={workspace?.sshHosts ?? []}
            selectedId={selectedId}
            onSelect={(id) => selectItem(id)}
          />
        )}

        {activeSection === "datasources" && (
          <DataSourceList
            sources={workspace?.dataSources ?? []}
            selectedId={selectedId}
            onSelect={(id) => selectItem(id)}
          />
        )}
      </div>
      {importDialogKind && (
        <AssetImportDialog
          kind={importDialogKind}
          onClose={() => setImportDialogKind(null)}
          onImported={async (firstId) => {
            await refreshWorkspace();
            if (firstId) selectItem(firstId);
          }}
        />
      )}
    </aside>
  );
}
