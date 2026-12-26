import { useState } from "react";
import type {
  AgentDefinition,
  DiscoveredExternalAgent,
  ExternalEndpointConfig,
  ExternalEndpointHealth,
} from "@nango/shared";
import { Plus, RefreshCw } from "lucide-react";
import { BuiltinAgentList } from "./BuiltinAgentList";
import { ExternalEndpointDialog } from "./ExternalEndpointDialog";
import { ExternalEndpointList } from "./ExternalEndpointList";

type AgentPanelTab = "builtin" | "external";

const TAB_STORAGE_KEY = "nango_agent_panel_tab";

function readInitialTab(): AgentPanelTab {
  try {
    return localStorage.getItem(TAB_STORAGE_KEY) === "external" ? "external" : "builtin";
  } catch {
    return "builtin";
  }
}

interface AgentPanelProps {
  agents: AgentDefinition[];
  endpoints: ExternalEndpointConfig[];
  externalAgents: DiscoveredExternalAgent[];
  externalHealth: Record<string, ExternalEndpointHealth>;
  selectedId: string | null;
  refreshing: boolean;
  onSelect: (id: string) => void;
  onStartChat: (agentId: string) => void;
  onRefreshBuiltin: () => void;
  onDiscoverExternal: (endpointId?: string) => Promise<void>;
  onEndpointsChanged: (savedId?: string) => Promise<void>;
}

export function AgentPanel({
  agents,
  endpoints,
  externalAgents,
  externalHealth,
  selectedId,
  refreshing,
  onSelect,
  onStartChat,
  onRefreshBuiltin,
  onDiscoverExternal,
  onEndpointsChanged,
}: AgentPanelProps) {
  const [tab, setTab] = useState<AgentPanelTab>(readInitialTab);
  const [discoveringAll, setDiscoveringAll] = useState(false);
  const [dialogEndpoint, setDialogEndpoint] = useState<ExternalEndpointConfig | null | undefined>(
    undefined,
  );

  function selectTab(next: AgentPanelTab) {
    setTab(next);
    try {
      localStorage.setItem(TAB_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota / private-mode restrictions.
    }
  }

  async function handleRefresh() {
    if (tab === "builtin") {
      onRefreshBuiltin();
      return;
    }
    setDiscoveringAll(true);
    try {
      await onDiscoverExternal();
    } finally {
      setDiscoveringAll(false);
    }
  }

  const busy = tab === "builtin" ? refreshing : discoveringAll;

  return (
    <>
      <div
        className="flex h-10 shrink-0 items-stretch justify-between border-b border-border px-2"
        role="tablist"
        aria-label="Agent categories"
      >
        <div className="flex items-stretch gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "builtin"}
            onClick={() => selectTab("builtin")}
            className={`flex items-center gap-1.5 border-b-2 px-2 text-xs font-medium transition ${
              tab === "builtin"
                ? "border-indigo-500 text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <span>Built-in</span>
            <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
              {agents.length}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "external"}
            onClick={() => selectTab("external")}
            className={`flex items-center gap-1.5 border-b-2 px-2 text-xs font-medium transition ${
              tab === "external"
                ? "border-indigo-500 text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            <span>External</span>
            <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
              {externalAgents.length}
            </span>
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              if (tab === "builtin") onSelect("__new__");
              else setDialogEndpoint(null);
            }}
            title={tab === "builtin" ? "New Built-in Agent" : "Add External Endpoint"}
            aria-label={tab === "builtin" ? "New Built-in Agent" : "Add External Endpoint"}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleRefresh()}
            title="Refresh"
            aria-label="Refresh agents"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2">
        {tab === "builtin" ? (
          <BuiltinAgentList
            agents={agents}
            selectedId={selectedId}
            onSelect={onSelect}
            onStartChat={onStartChat}
            onCreateNew={() => onSelect("__new__")}
          />
        ) : (
          <ExternalEndpointList
            endpoints={endpoints}
            agents={externalAgents}
            healthMap={externalHealth}
            selectedId={selectedId}
            onSelect={onSelect}
            onStartChat={onStartChat}
            onEditEndpoint={(ep) => setDialogEndpoint(ep)}
            onDiscoverEndpoint={(id) => onDiscoverExternal(id)}
            onAddNew={() => setDialogEndpoint(null)}
          />
        )}
      </div>

      {dialogEndpoint !== undefined && (
        <ExternalEndpointDialog
          initial={dialogEndpoint}
          existingIds={endpoints.map((e) => e.id)}
          onClose={() => setDialogEndpoint(undefined)}
          onSaved={async (savedId) => {
            await onEndpointsChanged(savedId);
          }}
          onDeleted={async () => {
            await onEndpointsChanged();
          }}
        />
      )}
    </>
  );
}
