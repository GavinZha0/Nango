/**
 * Nango shadcn/Tailwind v4 theme mapping for CopilotKit standard A2UI components.
 *
 * Maps `--a2ui-*` design tokens to Nango's CSS variables (`src/app/globals.css`),
 * which automatically switch between `:root` and `.dark`. Semantic status tints
 * and chart series colors intentionally keep CopilotKit's multi-hue defaults.
 */

import type { GenerativeUITheme } from "@copilotkit/shared/generative-ui";

export const NANGO_A2UI_THEME: GenerativeUITheme = {
  "--a2ui-font-family": "var(--font-sans)",

  // Text
  "--a2ui-color-text-default": "var(--foreground)",
  "--a2ui-color-text-prose": "var(--foreground)",
  "--a2ui-color-text-primary": "var(--foreground)",
  "--a2ui-color-text-emphasis": "var(--foreground)",
  "--a2ui-color-text-secondary": "var(--muted-foreground)",
  "--a2ui-color-text-tertiary": "var(--muted-foreground)",
  "--a2ui-color-text-danger": "var(--destructive)",

  // Surfaces & panels
  "--a2ui-color-surface": "var(--card)",
  "--a2ui-color-surface-secondary": "var(--secondary)",
  "--a2ui-color-surface-tertiary": "var(--accent)",
  "--a2ui-color-surface-elevated": "var(--popover)",
  "--a2ui-color-surface-elevated-secondary": "var(--secondary)",
  "--a2ui-color-surface-inverted": "var(--primary)",
  "--a2ui-color-surface-soft": "var(--secondary)",
  "--a2ui-color-panel": "var(--secondary)",
  "--a2ui-color-control": "var(--background)",

  // Borders & controls
  "--a2ui-color-border-default": "var(--border)",
  "--a2ui-color-border-subtle": "var(--border)",
  "--a2ui-color-border-strong": "var(--input)",
  "--a2ui-color-border-control": "var(--input)",
  "--a2ui-color-accent": "var(--primary)",
  "--a2ui-color-on-accent": "var(--primary-foreground)",
  "--a2ui-color-focus": "var(--ring)",
  "--a2ui-color-badge-secondary": "var(--secondary)",

  // Radii synced to Nango's `--radius` scale
  "--a2ui-radius-sm": "var(--radius-sm)",
  "--a2ui-radius-md": "var(--radius-md)",
  "--a2ui-radius-lg": "var(--radius-lg)",
  "--a2ui-radius-xl": "var(--radius-xl)",
  "--a2ui-radius-2xl": "var(--radius-2xl)",
  "--a2ui-radius-3xl": "var(--radius-3xl)",
  "--a2ui-radius-4xl": "var(--radius-4xl)",

  dark: {
    "--a2ui-color-control": "var(--secondary)",
  },
};
