"use client";

import {
  createGenerativeUI,
  standardUI,
  type GenerativeUIConfig,
} from "@copilotkit/react-core/v2/generative-ui";

import { NANGO_A2UI_COMPONENTS } from "@/components/workspace/a2ui/KpiCard";
import {
  STANDARD_UI_COMPONENT_NAMES,
  type StandardUiComponentName,
} from "@/lib/generative-ui/catalog";
import { NANGO_A2UI_FUNCTIONS } from "@/lib/generative-ui/functions";
import { NANGO_A2UI_THEME } from "@/lib/generative-ui/theme";

/**
 * Build a CopilotKit `generativeUI` config scoped to `agentId`, trimmed
 * to the admin-enabled standard A2UI components, and extended with Nango's
 * custom components (`KpiCard`), local workspace functions, and shadcn theme.
 */
export function buildGenerativeUiConfig(
  enabledComponents: readonly StandardUiComponentName[],
  agentId: string,
): GenerativeUIConfig | undefined {
  if (enabledComponents.length === 0) return undefined;
  const keep = new Set<string>(enabledComponents);
  const omitList = STANDARD_UI_COMPONENT_NAMES.filter((name) => !keep.has(name));
  const base = omitList.length === 0 ? standardUI : standardUI.omit([...omitList]);
  const ui = createGenerativeUI({
    id: "nango/workspace@1",
    extends: [base],
    functions: NANGO_A2UI_FUNCTIONS,
    components: NANGO_A2UI_COMPONENTS,
  });
  return {
    ui,
    agentIds: [agentId],
    theme: NANGO_A2UI_THEME,
  };
}
