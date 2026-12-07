/**
 * Isomorphic declarations for Nango first-party custom A2UI components.
 *
 * Kept free of React imports so server-side headless catalogs (`surface.ts`)
 * and client-side React renderers (`KpiCard.tsx`, `generative-ui.ts`) share
 * the exact same Zod prop schemas and descriptions.
 */

import { z } from "zod";

export const kpiCardPropsSchema = z.object({
  label: z
    .string()
    .describe("Metric name or title shown above the value, e.g. 'Monthly Revenue' or 'P95 Latency'."),
  value: z
    .union([z.string(), z.number()])
    .describe("Formatted primary metric value, e.g. '$128.4K', '99.95%', or 42."),
  unit: z
    .string()
    .optional()
    .describe("Optional short unit suffix shown next to the value, e.g. 'ms', 'req/s', or 'GB'."),
  delta: z
    .string()
    .optional()
    .describe("Optional change indicator badge text, e.g. '+12.4%' or '-18ms'."),
  trend: z
    .enum(["up", "down", "neutral"])
    .optional()
    .describe(
      "Semantic trend direction for delta styling: 'up' (green), 'down' (red), or 'neutral'.",
    ),
  tone: z
    .enum(["default", "success", "warning", "danger", "info"])
    .optional()
    .describe("Optional semantic highlight tone for the card border and accent."),
  hint: z
    .string()
    .optional()
    .describe("Optional concise footnote or comparison period, e.g. 'vs last 30 days'."),
});

export type KpiCardProps = z.infer<typeof kpiCardPropsSchema>;

export const KPI_CARD_DECLARATION = {
  description:
    "Compact KPI metric card displaying a metric label, prominent formatted value, optional unit, trend delta badge, semantic tone, and comparison hint. Prefer KpiCard inside a Grid or Row over hand-assembling nested Card + Column + Text + Badge trees for KPI summaries.",
  props: kpiCardPropsSchema,
  parameterOrder: ["label", "value", "unit", "delta", "trend", "tone", "hint"] as const,
  accessibility: "self" as const,
};

export const NANGO_CUSTOM_COMPONENT_DECLARATIONS = {
  KpiCard: KPI_CARD_DECLARATION,
} as const;
