import { Fragment } from "react";
import { ChevronRight } from "lucide-react";
import type { SecurityCheckpointId, SecurityStage } from "@nango/shared";
import type { SecurityMapNodeDto } from "../../lib/api";
import { NodeCard } from "./NodeCard";

const STAGES: ReadonlyArray<{ id: SecurityStage; label: string }> = [
  { id: "ingress", label: "Ingress" },
  { id: "pre_tool", label: "Pre-tool" },
  { id: "execution", label: "Execution" },
  { id: "tool_result", label: "Tool result" },
  { id: "egress", label: "Egress" },
];

interface StageMapProps {
  nodes: SecurityMapNodeDto[];
  selectedNodeId: SecurityCheckpointId | null;
  onSelectNode: (node: SecurityMapNodeDto) => void;
  onOpenNodeAudit: (nodeId: SecurityCheckpointId) => void;
}

export function StageMap({ nodes, selectedNodeId, onSelectNode, onOpenNodeAudit }: StageMapProps) {
  return (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto_minmax(0,1fr)_auto_minmax(0,1fr)_auto_minmax(0,1fr)] md:items-start md:gap-2">
      {STAGES.map((stage, idx) => {
        const stageNodes = nodes.filter((n) => n.stage === stage.id);
        return (
          <Fragment key={stage.id}>
            <section className="flex flex-col gap-2.5 min-w-0">
              <header className="flex items-center justify-between border-b border-border pb-1.5">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {stage.label}
                </h2>
                <span className="text-[11px] font-mono text-muted-foreground">
                  {stageNodes.length}
                </span>
              </header>
              <div className="flex flex-col gap-2">
                {stageNodes.map((node) => (
                  <NodeCard
                    key={node.id}
                    node={node}
                    selected={selectedNodeId === node.id}
                    onSelect={() => onSelectNode(node)}
                    onOpenAudit={() => onOpenNodeAudit(node.id)}
                  />
                ))}
              </div>
            </section>
            {idx < STAGES.length - 1 && (
              <div className="hidden md:flex items-center justify-center pt-9 text-muted-foreground/50">
                <ChevronRight className="h-4 w-4" />
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
