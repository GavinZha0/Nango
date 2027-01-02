// Compact V1-style tabbed capability picker (Tool / MCP / Skills / KB / SSH / Datasource).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  alphabeticCompare,
  type DataSourceConfig,
  type KbDefinition,
  type McpServerConfig,
  type SkillDefinition,
  type SshHostConfig,
  type ToolGroupConfig,
} from "@nango/shared";
import { ChevronLeft, ChevronRight, Layers } from "lucide-react";

type CapabilityTab = "tool" | "mcp" | "skills" | "kb" | "ssh" | "datasource";

export interface BuiltinCapabilityItem {
  readonly id: string;
  readonly label: string;
  readonly tools: readonly string[];
}

// Built-in capabilities shown under the Tool tab; sorted alphabetically by display label.
const IMPLEMENTED_BUILTIN_TOOLS: readonly BuiltinCapabilityItem[] = [
  { id: "a2ui", label: "Generate A2UI", tools: ["render_a2ui"] },
  { id: "run_code", label: "Code Sandbox", tools: ["run_code"] },
  { id: "run_cmd", label: "Command line", tools: ["run_cmd"] },
  { id: "html", label: "Generate HTML", tools: ["render_html", "edit_html"] },
  { id: "read_file", label: "Read file", tools: ["read_file", "list_dir"] },
  {
    id: "schedule",
    label: "Schedules",
    tools: ["schedule", "list_schedules", "create_schedule", "update_schedule", "delete_schedule"],
  },
  { id: "slides", label: "Generate Slides", tools: ["render_slides", "edit_slides"] },
  {
    id: "codeflow",
    label: "Author Codeflows",
    tools: [
      "list_codeflows",
      "get_codeflow",
      "create_codeflow",
      "patch_codeflow",
      "validate_codeflow",
      "run_codeflow",
    ],
  },
  { id: "write_file", label: "Write file", tools: ["write_file"] },
].sort((a, b) => alphabeticCompare(a.label, b.label));

interface AgentToolTabsProps {
  allowedTools: string[];
  allowWrites: boolean;
  a2ui: boolean;
  html: boolean;
  slides: boolean;
  codeflow: boolean;
  mcpServers: McpServerConfig[];
  selectedMcp: string[];
  toolGroups: ToolGroupConfig[];
  selectedToolGroups: string[];
  skills: SkillDefinition[];
  selectedSkills: string[];
  kbs: KbDefinition[];
  selectedKbs: string[];
  sshHosts: SshHostConfig[];
  selectedSshHosts: string[];
  dataSources: DataSourceConfig[];
  selectedDataSources: string[];
  onToggleBuiltinTool: (item: BuiltinCapabilityItem) => void;
  onToggleMcp: (id: string) => void;
  onToggleToolGroup: (id: string) => void;
  onToggleSkill: (id: string) => void;
  onToggleKb: (id: string) => void;
  onToggleSshHost: (id: string) => void;
  onToggleDataSource: (id: string) => void;
}

export function AgentToolTabs({
  allowedTools,
  allowWrites,
  a2ui,
  html,
  slides,
  codeflow,
  mcpServers,
  selectedMcp,
  toolGroups,
  selectedToolGroups,
  skills,
  selectedSkills,
  kbs,
  selectedKbs,
  sshHosts,
  selectedSshHosts,
  dataSources,
  selectedDataSources,
  onToggleBuiltinTool,
  onToggleMcp,
  onToggleToolGroup,
  onToggleSkill,
  onToggleKb,
  onToggleSshHost,
  onToggleDataSource,
}: AgentToolTabsProps) {
  const [activeTab, setActiveTab] = useState<CapabilityTab>("tool");
  const tabListRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const checkScroll = useCallback(() => {
    const el = tabListRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 1);
    setCanScrollRight(el.scrollLeft < el.scrollWidth - el.clientWidth - 1);
  }, []);

  useEffect(() => {
    const el = tabListRef.current;
    if (!el) return;
    el.addEventListener("scroll", checkScroll);
    window.addEventListener("resize", checkScroll);
    checkScroll();
    return () => {
      el.removeEventListener("scroll", checkScroll);
      window.removeEventListener("resize", checkScroll);
    };
  }, [checkScroll]);

  const sortedMcpEntries = useMemo(() => {
    const groupItems = toolGroups.map((g) => ({
      kind: "group" as const,
      id: g.id,
      group: undefined as string | undefined,
      sortKey: g.id,
      fullLabel: g.id,
    }));
    const serverItems = mcpServers.map((m) => {
      const group = m.group?.trim() || undefined;
      const fullLabel = group ? `${group}/${m.id}` : m.id;
      return {
        kind: "server" as const,
        id: m.id,
        group,
        sortKey: fullLabel,
        fullLabel,
      };
    });
    return [...groupItems, ...serverItems].sort((a, b) => alphabeticCompare(a.sortKey, b.sortKey));
  }, [mcpServers, toolGroups]);

  const sortedSkills = useMemo(
    () => [...skills].sort((a, b) => alphabeticCompare(a.name, b.name)),
    [skills],
  );
  const sortedKbs = useMemo(
    () => [...kbs].sort((a, b) => alphabeticCompare(a.name, b.name)),
    [kbs],
  );

  const isBuiltinChecked = (item: BuiltinCapabilityItem): boolean => {
    if (item.id === "a2ui") return a2ui;
    if (item.id === "html") return html;
    if (item.id === "slides") return slides;
    if (item.id === "codeflow") return codeflow;
    if (item.id === "write_file") return allowWrites || allowedTools.includes("write_file");
    return allowedTools.includes(item.id);
  };

  const selectedBuiltinCount = IMPLEMENTED_BUILTIN_TOOLS.filter(isBuiltinChecked).length;

  const tabs: ReadonlyArray<{
    id: CapabilityTab;
    label: string;
    selected: number;
    total: number;
  }> = [
    {
      id: "tool",
      label: "Tool",
      selected: selectedBuiltinCount,
      total: IMPLEMENTED_BUILTIN_TOOLS.length,
    },
    {
      id: "mcp",
      label: "MCP",
      selected: selectedMcp.length + selectedToolGroups.length,
      total: mcpServers.length + toolGroups.length,
    },
    { id: "skills", label: "Skills", selected: selectedSkills.length, total: skills.length },
    { id: "kb", label: "KB", selected: selectedKbs.length, total: kbs.length },
    { id: "ssh", label: "SSH", selected: selectedSshHosts.length, total: sshHosts.length },
    {
      id: "datasource",
      label: "Datasource",
      selected: selectedDataSources.length,
      total: dataSources.length,
    },
  ];

  function scrollTabs(dir: "left" | "right") {
    tabListRef.current?.scrollBy({ left: dir === "left" ? -120 : 120, behavior: "smooth" });
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative mx-4 mt-3 flex shrink-0 items-center rounded-lg border border-border/50 bg-muted/40 p-1">
        {canScrollLeft && (
          <button
            type="button"
            onClick={() => scrollTabs("left")}
            aria-label="Scroll tabs left"
            className="absolute left-1 z-10 flex h-6 w-6 items-center justify-center rounded-full border border-border/60 bg-background/90 shadow-sm hover:bg-muted"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
        )}

        <div ref={tabListRef} className="flex flex-1 gap-1 overflow-x-auto scroll-smooth">
          {tabs.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition ${
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:bg-background/40 hover:text-foreground"
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`rounded px-1 font-mono text-[10px] tabular-nums ${
                    active
                      ? "bg-indigo-500/15 text-indigo-400"
                      : "bg-muted-foreground/10 text-muted-foreground/70"
                  }`}
                >
                  {tab.selected}/{tab.total}
                </span>
              </button>
            );
          })}
        </div>

        {canScrollRight && (
          <button
            type="button"
            onClick={() => scrollTabs("right")}
            aria-label="Scroll tabs right"
            className="absolute right-1 z-10 flex h-6 w-6 items-center justify-center rounded-full border border-border/60 bg-background/90 shadow-sm hover:bg-muted"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {activeTab === "tool" && (
          <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 xl:grid-cols-3">
            {IMPLEMENTED_BUILTIN_TOOLS.map((item) => (
              <label
                key={item.id}
                title={item.label}
                className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-accent/40"
              >
                <input
                  type="checkbox"
                  className="shrink-0"
                  checked={isBuiltinChecked(item)}
                  onChange={() => onToggleBuiltinTool(item)}
                />
                <span className="truncate font-medium">{item.label}</span>
              </label>
            ))}
          </div>
        )}

        {activeTab === "mcp" &&
          (sortedMcpEntries.length === 0 ? (
            <p className="text-xs text-muted-foreground">No MCP servers or tool groups yet.</p>
          ) : (
            <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 xl:grid-cols-3">
              {sortedMcpEntries.map((item) => (
                <label
                  key={`${item.kind}:${item.id}`}
                  title={item.fullLabel}
                  className="flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-xs hover:bg-accent/40"
                >
                  <input
                    type="checkbox"
                    className="shrink-0"
                    checked={
                      item.kind === "group"
                        ? selectedToolGroups.includes(item.id)
                        : selectedMcp.includes(item.id)
                    }
                    onChange={() =>
                      item.kind === "group" ? onToggleToolGroup(item.id) : onToggleMcp(item.id)
                    }
                  />
                  {item.kind === "group" && (
                    <Layers className="h-3 w-3 shrink-0 text-muted-foreground" />
                  )}
                  <span className="truncate">
                    {item.group && (
                      <span className="font-normal text-muted-foreground/75">{item.group}/</span>
                    )}
                    <span className="font-medium">{item.id}</span>
                  </span>
                </label>
              ))}
            </div>
          ))}

        {activeTab === "skills" &&
          (sortedSkills.length === 0 ? (
            <p className="text-xs text-muted-foreground">No skills configured yet.</p>
          ) : (
            <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 xl:grid-cols-3">
              {sortedSkills.map((s) => (
                <label
                  key={s.id}
                  title={s.name}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-accent/40"
                >
                  <input
                    type="checkbox"
                    className="shrink-0"
                    checked={selectedSkills.includes(s.id)}
                    onChange={() => onToggleSkill(s.id)}
                  />
                  <span className="truncate font-medium">{s.name}</span>
                </label>
              ))}
            </div>
          ))}

        {activeTab === "kb" &&
          (sortedKbs.length === 0 ? (
            <p className="text-xs text-muted-foreground">No knowledge bases configured yet.</p>
          ) : (
            <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 xl:grid-cols-3">
              {sortedKbs.map((kb) => (
                <label
                  key={kb.id}
                  title={kb.description || kb.name}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-accent/40"
                >
                  <input
                    type="checkbox"
                    className="shrink-0"
                    checked={selectedKbs.includes(kb.id)}
                    onChange={() => onToggleKb(kb.id)}
                  />
                  <span
                    className={`truncate font-medium ${!kb.enabled ? "text-muted-foreground line-through" : ""}`}
                  >
                    {kb.name}
                  </span>
                </label>
              ))}
            </div>
          ))}
        {activeTab === "ssh" &&
          (sshHosts.length === 0 ? (
            <p className="text-xs text-muted-foreground">No SSH hosts configured yet.</p>
          ) : (
            <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 xl:grid-cols-3">
              {[...sshHosts]
                .sort((a, b) => alphabeticCompare(a.name, b.name))
                .map((h) => (
                  <label
                    key={h.id}
                    title={h.description || `${h.host}:${h.port}`}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-accent/40"
                  >
                    <input
                      type="checkbox"
                      className="shrink-0"
                      checked={selectedSshHosts.includes(h.id)}
                      onChange={() => onToggleSshHost(h.id)}
                    />
                    <span
                      className={`truncate font-medium ${!h.enabled ? "text-muted-foreground line-through" : ""}`}
                    >
                      {h.name}
                    </span>
                  </label>
                ))}
            </div>
          ))}
        {activeTab === "datasource" &&
          (dataSources.length === 0 ? (
            <p className="text-xs text-muted-foreground">No data sources configured yet.</p>
          ) : (
            <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 xl:grid-cols-3">
              {[...dataSources]
                .sort((a, b) => alphabeticCompare(a.name, b.name))
                .map((ds) => (
                  <label
                    key={ds.id}
                    title={ds.description || `${ds.provider}: ${ds.database}`}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-accent/40"
                  >
                    <input
                      type="checkbox"
                      className="shrink-0"
                      checked={selectedDataSources.includes(ds.id)}
                      onChange={() => onToggleDataSource(ds.id)}
                    />
                    <span
                      className={`truncate font-medium ${!ds.enabled ? "text-muted-foreground line-through" : ""}`}
                    >
                      {ds.name}
                    </span>
                  </label>
                ))}
            </div>
          ))}
      </div>
    </div>
  );
}
