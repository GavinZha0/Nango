import type { SecurityMapNodeDto } from "@nango/shared";
import { Lock, Shield, ShieldAlert, SlidersHorizontal } from "lucide-react";

interface NodeCardProps {
  node: SecurityMapNodeDto;
  selected: boolean;
  onSelect: () => void;
  onOpenAudit: () => void;
}

function kindMeta(node: SecurityMapNodeDto) {
  if (node.kind === "P") {
    return {
      Icon: Lock,
      badge: "Platform",
      iconClass: "text-muted-foreground",
      borderClass: "border-border bg-muted/30",
    };
  }
  if (node.kind === "I") {
    return {
      Icon: Shield,
      badge: "Always on",
      iconClass: node.enabled ? "text-amber-500" : "text-muted-foreground",
      borderClass: node.enabled
        ? "border-amber-500/30 bg-amber-500/5 hover:border-amber-500/60"
        : "border-border bg-muted/20 hover:border-border",
    };
  }
  if (node.kind === "C*") {
    return {
      Icon: ShieldAlert,
      badge: "Locked + Rules",
      iconClass: "text-emerald-500",
      borderClass: "border-emerald-500/30 bg-emerald-500/5 hover:border-emerald-500/60",
    };
  }
  return {
    Icon: SlidersHorizontal,
    badge: node.planned ? "Planned" : "Configurable",
    iconClass: node.planned
      ? "text-muted-foreground"
      : node.enabled
        ? "text-emerald-500"
        : "text-muted-foreground",
    borderClass: node.planned
      ? "border-dashed border-border/80 bg-muted/15 opacity-75 hover:opacity-100"
      : "border-emerald-500/30 bg-emerald-500/5 hover:border-emerald-500/60",
  };
}

export function NodeCard({ node, selected, onSelect, onOpenAudit }: NodeCardProps) {
  const { Icon, badge, iconClass, borderClass } = kindMeta(node);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className={`group flex flex-col gap-1.5 rounded-lg border p-3 text-left transition cursor-pointer ${borderClass} ${
        selected ? "ring-2 ring-primary/50" : ""
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <Icon className={`h-3.5 w-3.5 shrink-0 ${iconClass}`} />
          <span className="text-xs font-semibold text-foreground leading-snug">{node.title}</span>
        </div>
        {node.hits24h > 0 && (
          <button
            type="button"
            title={`${node.hits24h} hits in the last 24h — view in Audit`}
            onClick={(e) => {
              e.stopPropagation();
              onOpenAudit();
            }}
            className="shrink-0 rounded-full bg-destructive/15 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-destructive hover:bg-destructive/25"
          >
            {node.hits24h}
          </button>
        )}
      </div>

      <p className="text-[11px] text-muted-foreground leading-snug">{node.summary}</p>

      <div className="mt-0.5 flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
        <span className="rounded bg-background/70 px-1.5 py-0.5 font-medium border border-border/60">
          {badge}
        </span>
        <span className="font-mono truncate">{node.owner}</span>
      </div>
    </div>
  );
}
