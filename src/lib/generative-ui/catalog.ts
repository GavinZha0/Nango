/**
 * Isomorphic Generative UI (A2UI) component catalog constants & helpers.
 *
 * Kept free of `@copilotkit/*` and React imports so server routes,
 * `config/defaults.ts`, and client components can share the exact same
 * component names and parsing logic without pulling CopilotKit CSS.
 */

export const GENERATIVE_UI_CONFIG_KEY = "generative_ui.enabled_components";

/** All 68 components exposed by `@copilotkit/react-core/v2/generative-ui` `standardUI`. */
export const STANDARD_UI_COMPONENT_NAMES = [
  "Box",
  "Column",
  "Row",
  "Grid",
  "GridItem",
  "Card",
  "Flow",
  "FlowItem",
  "Carousel",
  "CarouselItem",
  "CarouselMediaItem",
  "Spacer",
  "Divider",
  "Tabs",
  "Title",
  "Text",
  "Caption",
  "Label",
  "Bold",
  "Italic",
  "Underline",
  "Strikethrough",
  "Badge",
  "Blockquote",
  "Code",
  "Markdown",
  "Math",
  "ShimmerText",
  "Link",
  "Button",
  "Pressable",
  "Form",
  "TextField",
  "TextArea",
  "Select",
  "CheckBox",
  "Radio",
  "RadioGroup",
  "Slider",
  "SegmentedControl",
  "ChoicePicker",
  "DateTimeInput",
  "PulseIndicator",
  "FlashcardFlip",
  "Popover",
  "PopoverTrigger",
  "PopoverContent",
  "Modal",
  "Table",
  "TableSection",
  "TableRow",
  "TableCell",
  "List",
  "ListItem",
  "Chart",
  "Map",
  "Image",
  "Icon",
  "Favicon",
  "Svg",
  "Video",
  "AudioPlayer",
  "HtmlView",
  "LinkCard",
  "Citation",
  "FollowUp",
  "EntityCard",
  "ImageGrid",
] as const;

export type StandardUiComponentName = (typeof STANDARD_UI_COMPONENT_NAMES)[number];

export interface GenerativeUiComponentGroup {
  readonly id: GenerativeUiGroupId;
  readonly label: string;
  readonly components: readonly StandardUiComponentName[];
}

export type GenerativeUiGroupId =
  | "layout_typography"
  | "tables_lists_charts"
  | "cards_links_carousel"
  | "overlays_effects"
  | "images_graphics"
  | "map"
  | "audio_video"
  | "interactive_controls"
  | "forms_actions"
  | "embedded_html";

/**
 * Exact 10-group partition of all 68 `standardUI` components.
 * Keeps parent-child component families (e.g. Table*, Grid*, Popover*, Carousel*)
 * together and separates client-side input controls from agent-event actions.
 */
export const GENERATIVE_UI_COMPONENT_GROUPS: readonly GenerativeUiComponentGroup[] = [
  {
    id: "layout_typography",
    label: "Layout & Typography",
    components: [
      "Box",
      "Column",
      "Row",
      "Grid",
      "GridItem",
      "Card",
      "Flow",
      "FlowItem",
      "Spacer",
      "Divider",
      "Tabs",
      "Title",
      "Text",
      "Caption",
      "Label",
      "Bold",
      "Italic",
      "Underline",
      "Strikethrough",
      "Badge",
      "Blockquote",
      "Markdown",
      "Code",
      "Math",
    ],
  },
  {
    id: "tables_lists_charts",
    label: "Tables, Lists & Charts",
    components: [
      "Table",
      "TableSection",
      "TableRow",
      "TableCell",
      "List",
      "ListItem",
      "Chart",
    ],
  },
  {
    id: "cards_links_carousel",
    label: "Cards, Links & Carousel",
    components: [
      "Link",
      "LinkCard",
      "Citation",
      "EntityCard",
      "Carousel",
      "CarouselItem",
      "CarouselMediaItem",
    ],
  },
  {
    id: "overlays_effects",
    label: "Overlays & Effects",
    components: [
      "Popover",
      "PopoverTrigger",
      "PopoverContent",
      "Modal",
      "FlashcardFlip",
      "PulseIndicator",
      "ShimmerText",
    ],
  },
  {
    id: "images_graphics",
    label: "Images & Graphics",
    components: ["Image", "ImageGrid", "Icon", "Favicon", "Svg"],
  },
  {
    id: "map",
    label: "Map",
    components: ["Map"],
  },
  {
    id: "audio_video",
    label: "Audio & Video",
    components: ["Video", "AudioPlayer"],
  },
  {
    id: "interactive_controls",
    label: "Interactive Controls",
    components: [
      "TextField",
      "TextArea",
      "Select",
      "CheckBox",
      "Radio",
      "RadioGroup",
      "Slider",
      "SegmentedControl",
      "ChoicePicker",
      "DateTimeInput",
    ],
  },
  {
    id: "forms_actions",
    label: "Forms & Actions",
    components: ["Form", "Button", "Pressable", "FollowUp"],
  },
  {
    id: "embedded_html",
    label: "Embedded HTML",
    components: ["HtmlView"],
  },
] as const;

const VALID_COMPONENT_SET: ReadonlySet<string> = new Set(STANDARD_UI_COMPONENT_NAMES);

const GROUP_BY_ID: ReadonlyMap<GenerativeUiGroupId, GenerativeUiComponentGroup> = new Map(
  GENERATIVE_UI_COMPONENT_GROUPS.map((g) => [g.id, g]),
);

/** Default 2 groups enabled out of the box (core display: layout/text + tables/lists/charts). */
export const DEFAULT_GENERATIVE_UI_GROUPS: readonly GenerativeUiGroupId[] = [
  "layout_typography",
  "tables_lists_charts",
];

/** Default enabled components expanded from `DEFAULT_GENERATIVE_UI_GROUPS` in canonical order. */
export const DEFAULT_GENERATIVE_UI_COMPONENTS: readonly StandardUiComponentName[] =
  expandGenerativeUiGroups(DEFAULT_GENERATIVE_UI_GROUPS);

/** Expand group IDs into deduplicated component names in canonical catalog order. */
export function expandGenerativeUiGroups(
  groupIds: readonly GenerativeUiGroupId[],
): StandardUiComponentName[] {
  const selected = new Set<StandardUiComponentName>();
  for (const id of groupIds) {
    const group = GROUP_BY_ID.get(id);
    if (!group) continue;
    for (const comp of group.components) {
      selected.add(comp);
    }
  }
  return STANDARD_UI_COMPONENT_NAMES.filter((name) => selected.has(name));
}

/** Parse a comma-separated component list from `config` into valid component names. */
export function parseGenerativeUiComponents(
  raw: string | null | undefined,
): StandardUiComponentName[] {
  if (!raw || !raw.trim()) return [];
  const seen = new Set<StandardUiComponentName>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (VALID_COMPONENT_SET.has(trimmed)) {
      seen.add(trimmed as StandardUiComponentName);
    }
  }
  return [...seen];
}

/** Derive enabled group IDs from a stored comma-separated component list. */
export function parseGenerativeUiGroups(
  raw: string | null | undefined,
): GenerativeUiGroupId[] {
  const enabled = new Set(parseGenerativeUiComponents(raw));
  if (enabled.size === 0) return [];
  return GENERATIVE_UI_COMPONENT_GROUPS.filter((group) =>
    group.components.some((comp) => enabled.has(comp)),
  ).map((group) => group.id);
}

/** Serialize selected component names in canonical catalog order. */
export function serializeGenerativeUiComponents(
  names: readonly string[],
): string {
  const selected = new Set(names);
  return STANDARD_UI_COMPONENT_NAMES.filter((n) => selected.has(n)).join(",");
}

/** Serialize selected group IDs as a canonical comma-separated component list. */
export function serializeGenerativeUiGroups(
  groupIds: readonly GenerativeUiGroupId[],
): string {
  return expandGenerativeUiGroups(groupIds).join(",");
}

const GROUP_CAPABILITY_LABELS: Record<GenerativeUiGroupId, string> = {
  layout_typography: "structured layouts, cards, tabs, and reports",
  tables_lists_charts: "tables, lists, and standard charts",
  cards_links_carousel: "link/entity cards, citations, and carousels",
  overlays_effects: "popovers, modals, and flashcards",
  images_graphics: "images, image grids, and icons",
  map: "maps",
  audio_video: "audio and video players",
  interactive_controls: "interactive controls and client-side calculators/filters",
  forms_actions: "forms, action buttons, and follow-up suggestions",
  embedded_html: "inline HTML views",
};

/**
 * Build the system-prompt UI tool priority block aligned with the currently
 * enabled A2UI component groups so the model never attempts disabled categories.
 */
export function buildGenerativeUiPriorityBlock(params: {
  enabledGroups: readonly GenerativeUiGroupId[];
  hasEcharts: boolean;
  hasHtmlPage: boolean;
  hasBentoSlides?: boolean;
}): string {
  const { enabledGroups, hasEcharts, hasHtmlPage, hasBentoSlides = false } = params;
  if (enabledGroups.length === 0) return "";

  const groupSet = new Set(enabledGroups);
  const hasInteractiveA2Ui =
    groupSet.has("interactive_controls") || groupSet.has("forms_actions");
  if (!hasEcharts && !hasHtmlPage && !hasBentoSlides && !hasInteractiveA2Ui) return "";

  const capabilities = enabledGroups
    .map((id) => GROUP_CAPABILITY_LABELS[id])
    .filter(Boolean);
  const hasStandardCharts = groupSet.has("tables_lists_charts");

  const lines: string[] = [
    "## UI & Visualization Tool Priority",
    `1. **When the \`render_ui\` tool is available, prefer it first** for ${capabilities.join("; ")}.`,
  ];

  let step = 2;
  if (hasEcharts) {
    lines.push(
      hasStandardCharts
        ? `${step}. **Use \`generate_echarts_config\`** when \`render_ui\` is unavailable or cannot express the chart (e.g. external dataset separation, multi-axis, custom tooltips, or specialized ECharts series).`
        : `${step}. **Use \`generate_echarts_config\`** for charts and data visualizations (the standard A2UI Chart component is disabled).`,
    );
    step += 1;
  }

  if (hasHtmlPage) {
    lines.push(
      `${step}. **Use \`generate_html_page\`** when \`render_ui\` is unavailable or cannot build the requested experience (e.g. free-form HTML/CSS/JS pages or interactive games).`,
    );
    step += 1;
  }

  if (hasBentoSlides) {
    lines.push(
      `${step}. **Use \`generate_bento_slides\`** for multi-slide presentations and slide decks.`,
    );
    step += 1;
  }

  if (hasInteractiveA2Ui) {
    lines.push(
      `${step}. **Use in-chat \`ask_user_*\` tools** for quick single-step choices, approvals, or date/time prompts; reserve \`render_ui\` for multi-field forms or rich structured Outcomes panels.`,
    );
  }

  return lines.join("\n");
}
