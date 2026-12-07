"use client";

/**
 * First-party Nango A2UI `KpiCard` component styled with Nango's shadcn tokens.
 */

import type { ReactElement } from "react";
import { Minus, TrendingDown, TrendingUp } from "lucide-react";
import { useGenerativeUIAccessibility } from "@copilotkit/react-core/v2/generative-ui";
import {
  KPI_CARD_DECLARATION,
  type KpiCardProps,
} from "@/lib/generative-ui/custom-declarations";
import { cn } from "@/lib/utils";

const TONE_CLASSES: Record<NonNullable<KpiCardProps["tone"]>, string> = {
  default: "border-border",
  success: "border-emerald-500/35 bg-emerald-500/[0.04]",
  warning: "border-amber-500/35 bg-amber-500/[0.04]",
  danger: "border-destructive/40 bg-destructive/[0.04]",
  info: "border-sky-500/35 bg-sky-500/[0.04]",
};

const TREND_BADGE_CLASSES: Record<NonNullable<KpiCardProps["trend"]>, string> = {
  up: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
  down: "bg-destructive/12 text-destructive",
  neutral: "bg-secondary text-muted-foreground",
};

export function KpiCard({
  label,
  value,
  unit,
  delta,
  trend = "neutral",
  tone = "default",
  hint,
}: KpiCardProps): ReactElement {
  const aria = useGenerativeUIAccessibility();
  const formattedValue = typeof value === "number" ? value.toLocaleString() : value;

  return (
    <div
      {...aria}
      data-slot="a2ui-kpi-card"
      className={cn(
        "flex min-w-0 w-full flex-col gap-1.5 rounded-lg border bg-card p-3.5 text-card-foreground shadow-2xs",
        TONE_CLASSES[tone],
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0 truncate text-xs font-medium text-muted-foreground" title={label}>
          {label}
        </span>
        {delta ? (
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-medium tabular-nums",
              TREND_BADGE_CLASSES[trend],
            )}
          >
            {trend === "up" ? (
              <TrendingUp className="h-3 w-3" aria-hidden />
            ) : trend === "down" ? (
              <TrendingDown className="h-3 w-3" aria-hidden />
            ) : (
              <Minus className="h-3 w-3" aria-hidden />
            )}
            <span>{delta}</span>
          </span>
        ) : null}
      </div>

      <div className="flex min-w-0 items-baseline gap-1">
        <span className="truncate text-2xl font-semibold leading-tight tracking-tight tabular-nums text-foreground">
          {formattedValue}
        </span>
        {unit ? (
          <span className="shrink-0 text-xs font-medium text-muted-foreground">
            {unit}
          </span>
        ) : null}
      </div>

      {hint ? (
        <p className="truncate text-xs text-muted-foreground" title={hint}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export const NANGO_A2UI_COMPONENTS = {
  KpiCard: {
    ...KPI_CARD_DECLARATION,
    component: KpiCard,
  },
};
