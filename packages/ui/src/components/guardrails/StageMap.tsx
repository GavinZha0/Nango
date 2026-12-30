import { Fragment } from "react";
import { ArrowDown } from "lucide-react";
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
    <div className="flex flex-col gap-2.5">
      {STAGES.map((stage, idx) => {
        const stageNodes = nodes.filter((n) => n.stage === stage.id);
        return (
          <Fragment key={stage.id}>
            <section className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/15 p-3">
              <header className="flex items-center">
                <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {idx + 1}. {stage.label}
                </h2>
              </header>
              <div
                className="grid gap-2"
                style={{
                  gridTemplateColumns: `repeat(${Math.max(1, stageNodes.length)}, minmax(0, 1fr))`,
                }}
              >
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
              <div className="flex justify-center text-muted-foreground/50">
                <ArrowDown className="h-3.5 w-3.5" />
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
