import { describe, expect, it } from "vitest";
import { themeStyleSheet } from "@copilotkit/shared/generative-ui";
import {
  DEFAULT_GENERATIVE_UI_COMPONENTS,
  DEFAULT_GENERATIVE_UI_GROUPS,
  GENERATIVE_UI_COMPONENT_GROUPS,
  STANDARD_UI_COMPONENT_NAMES,
  buildGenerativeUiPriorityBlock,
  expandGenerativeUiGroups,
  parseGenerativeUiComponents,
  parseGenerativeUiGroups,
  serializeGenerativeUiGroups,
} from "@/lib/generative-ui/catalog";
import { NANGO_A2UI_THEME } from "@/lib/generative-ui/theme";

describe("GENERATIVE_UI_COMPONENT_GROUPS", () => {
  it("partitions all 68 standardUI components into 10 disjoint groups with no gaps", () => {
    expect(GENERATIVE_UI_COMPONENT_GROUPS).toHaveLength(10);

    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const group of GENERATIVE_UI_COMPONENT_GROUPS) {
      expect(group.components.length).toBeGreaterThan(0);
      for (const comp of group.components) {
        if (seen.has(comp)) duplicates.push(comp);
        seen.add(comp);
      }
    }

    expect(duplicates).toEqual([]);
    expect(seen.size).toBe(STANDARD_UI_COMPONENT_NAMES.length);
    for (const comp of STANDARD_UI_COMPONENT_NAMES) {
      expect(seen.has(comp)).toBe(true);
    }
  });

  it("separates interactive controls from forms/actions while retaining map", () => {
    const ids = GENERATIVE_UI_COMPONENT_GROUPS.map((g) => g.id);
    expect(ids).toContain("map");
    expect(ids).toContain("interactive_controls");
    expect(ids).toContain("forms_actions");

    const serialized = serializeGenerativeUiGroups(["interactive_controls"]);
    expect(parseGenerativeUiGroups(serialized)).toEqual(["interactive_controls"]);
    expect(parseGenerativeUiComponents(serialized)).toContain("Slider");
    expect(parseGenerativeUiComponents(serialized)).not.toContain("Form");
  });

  it("defaults to 2 core display groups expanded to 31 components in canonical order", () => {
    expect(DEFAULT_GENERATIVE_UI_GROUPS).toEqual([
      "layout_typography",
      "tables_lists_charts",
    ]);
    expect(DEFAULT_GENERATIVE_UI_COMPONENTS).toHaveLength(31);
    expect(DEFAULT_GENERATIVE_UI_COMPONENTS).toEqual(
      expandGenerativeUiGroups(DEFAULT_GENERATIVE_UI_GROUPS),
    );
  });

  it("round-trips group selection through comma-separated component serialization", () => {
    const serialized = serializeGenerativeUiGroups(["map", "audio_video", "embedded_html"]);
    expect(parseGenerativeUiComponents(serialized)).toEqual([
      "Map",
      "Video",
      "AudioPlayer",
      "HtmlView",
    ]);
    expect(parseGenerativeUiGroups(serialized)).toEqual([
      "map",
      "audio_video",
      "embedded_html",
    ]);
  });

  it("maps legacy 15-component config values to the 2 default groups cleanly", () => {
    const legacy =
      "Card,Grid,GridItem,Column,Row,Tabs,Table,TableSection,TableRow,TableCell,Chart,Markdown,Title,Text,Badge";
    expect(parseGenerativeUiGroups(legacy)).toEqual([
      "layout_typography",
      "tables_lists_charts",
    ]);
  });

  it("handles empty or unknown values gracefully", () => {
    expect(parseGenerativeUiGroups("")).toEqual([]);
    expect(parseGenerativeUiGroups("UnknownComponent")).toEqual([]);
    expect(serializeGenerativeUiGroups([])).toBe("");
  });
});

describe("buildGenerativeUiPriorityBlock", () => {
  it("returns empty when no groups are enabled or no competing UI/interactive tools apply", () => {
    expect(
      buildGenerativeUiPriorityBlock({ enabledGroups: [], hasEcharts: true, hasHtmlPage: true }),
    ).toBe("");
    expect(
      buildGenerativeUiPriorityBlock({
        enabledGroups: ["layout_typography"],
        hasEcharts: false,
        hasHtmlPage: false,
        hasBentoSlides: false,
      }),
    ).toBe("");
  });

  it("steers charts directly to ECharts when tables_lists_charts group is disabled", () => {
    const prompt = buildGenerativeUiPriorityBlock({
      enabledGroups: ["layout_typography", "map"],
      hasEcharts: true,
      hasHtmlPage: true,
    });
    expect(prompt).toContain("structured layouts, cards, tabs, and reports; maps");
    expect(prompt).toContain("the standard A2UI Chart component is disabled");
    expect(prompt).toContain("3. **Use `generate_html_page`**");
  });

  it("mentions standard charts under render_ui when tables_lists_charts is enabled", () => {
    const prompt = buildGenerativeUiPriorityBlock({
      enabledGroups: ["layout_typography", "tables_lists_charts"],
      hasEcharts: true,
      hasHtmlPage: false,
    });
    expect(prompt).toContain("tables, lists, and standard charts");
    expect(prompt).toContain("when `render_ui` is unavailable or cannot express the chart");
    expect(prompt).not.toContain("generate_html_page");
  });

  it("includes Bento Slides and ask_user_* guidance when applicable", () => {
    const prompt = buildGenerativeUiPriorityBlock({
      enabledGroups: ["layout_typography", "forms_actions"],
      hasEcharts: false,
      hasHtmlPage: false,
      hasBentoSlides: true,
    });
    expect(prompt).toContain("2. **Use `generate_bento_slides`**");
    expect(prompt).toContain("3. **Use in-chat `ask_user_*` tools**");
  });
});

describe("NANGO_A2UI_THEME", () => {
  it("compiles every declared shadcn token mapping cleanly through themeStyleSheet", () => {
    const sheet = themeStyleSheet(NANGO_A2UI_THEME);
    expect(sheet).toBeDefined();
    expect(sheet?.id).toMatch(/^t[a-z0-9]+$/);

    const { dark, ...base } = NANGO_A2UI_THEME;
    for (const [key, val] of Object.entries(base)) {
      expect(sheet?.css).toContain(`${key}:${val}`);
    }
    for (const [key, val] of Object.entries(dark ?? {})) {
      expect(sheet?.css).toContain(`${key}:${val}`);
    }
  });
});
