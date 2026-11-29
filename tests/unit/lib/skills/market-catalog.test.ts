import { describe, expect, it } from "vitest";

import {
  SKILL_MARKET_CATALOG,
  filterSkillMarketCatalog,
  findSkillMarketItem,
} from "@/lib/skills/market-catalog";
import { parseGitHubSkillUrl } from "@/lib/skills/github-source";
import { isValidSkillName } from "@/lib/skills/parser";
import { alphabeticCompare } from "@/lib/utils/sort";

describe("skills/market-catalog", () => {
  it("loads a valid curated catalog with unique ids, valid slugs, and parseable GitHub URLs", () => {
    expect(SKILL_MARKET_CATALOG.length).toBeGreaterThanOrEqual(10);

    const names = SKILL_MARKET_CATALOG.map((item) => item.name);
    expect(names).toEqual([...names].sort(alphabeticCompare));

    const ids = new Set<string>();
    for (const item of SKILL_MARKET_CATALOG) {
      expect(item.id.trim().length).toBeGreaterThan(0);
      expect(ids.has(item.id)).toBe(false);
      ids.add(item.id);

      expect(isValidSkillName(item.name)).toBe(true);
      expect(item.description.trim().length).toBeGreaterThan(0);
      expect(item.category.trim().length).toBeGreaterThan(0);

      const parsed = parseGitHubSkillUrl(item.url);
      expect(parsed).not.toBeNull();
      expect(findSkillMarketItem(item.id)).toEqual(item);
    }

    expect(findSkillMarketItem("nonexistent-skill")).toBeNull();
  });

  it("filters by query across name, description, category, and setupHint in alphabetical order", () => {
    const designItems = filterSkillMarketCatalog(SKILL_MARKET_CATALOG, "Design");
    expect(designItems.length).toBeGreaterThanOrEqual(2);
    expect(designItems.map((i) => i.name)).toEqual(
      designItems.map((i) => i.name).sort(alphabeticCompare),
    );

    const searchDocx = filterSkillMarketCatalog(
      SKILL_MARKET_CATALOG,
      "docx",
    );
    expect(searchDocx.map((i) => i.id)).toEqual(["docx"]);

    const reversed = [...SKILL_MARKET_CATALOG].reverse();
    expect(filterSkillMarketCatalog(reversed, "").map((i) => i.name)).toEqual(
      SKILL_MARKET_CATALOG.map((i) => i.name),
    );
  });
});
