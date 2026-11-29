import { describe, expect, it } from "vitest";

import {
  SKILL_MARKET_CATALOG,
  SKILL_MARKET_CATEGORIES,
  filterSkillMarketCatalog,
  findSkillMarketItem,
} from "@/lib/skills/market-catalog";
import {
  buildGitHubTarballUrl,
  parseGitHubSkillUrl,
} from "@/lib/skills/github-url";
import { isValidSkillName } from "@/lib/skills/parser";
import { alphabeticCompare } from "@/lib/utils/sort";

describe("skills/market-catalog", () => {
  it("loads a valid curated catalog with unique ids, valid slugs, and parseable GitHub URLs", () => {
    expect(SKILL_MARKET_CATALOG.length).toBeGreaterThanOrEqual(10);
    expect(SKILL_MARKET_CATEGORIES[0]).toBe("All");

    const names = SKILL_MARKET_CATALOG.map((item) => item.name);
    expect(names).toEqual([...names].sort(alphabeticCompare));

    const categories = SKILL_MARKET_CATEGORIES.slice(1);
    expect(categories).toEqual([...categories].sort(alphabeticCompare));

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

  it("filters by query and category and preserves alphabetical order", () => {
    const designItems = filterSkillMarketCatalog(SKILL_MARKET_CATALOG, "", "Design");
    expect(designItems.length).toBeGreaterThanOrEqual(2);
    expect(designItems.every((i) => i.category === "Design")).toBe(true);
    expect(designItems.map((i) => i.name)).toEqual(
      designItems.map((i) => i.name).sort(alphabeticCompare),
    );

    const searchFrontend = filterSkillMarketCatalog(
      SKILL_MARKET_CATALOG,
      "frontend-design",
      "All",
    );
    expect(searchFrontend.map((i) => i.id)).toEqual(["frontend-design"]);

    const crossFilter = filterSkillMarketCatalog(
      SKILL_MARKET_CATALOG,
      "frontend-design",
      "Writing",
    );
    expect(crossFilter).toHaveLength(0);

    const reversed = [...SKILL_MARKET_CATALOG].reverse();
    expect(filterSkillMarketCatalog(reversed, "").map((i) => i.name)).toEqual(
      SKILL_MARKET_CATALOG.map((i) => i.name),
    );
  });
});

describe("skills/github-url", () => {
  it("parses GitHub tree URLs and repository root URLs", () => {
    expect(
      parseGitHubSkillUrl("https://github.com/anthropics/skills/tree/main/skills/frontend-design"),
    ).toEqual({
      owner: "anthropics",
      repo: "skills",
      ref: "main",
      packDir: "skills/frontend-design",
    });

    expect(
      parseGitHubSkillUrl("https://github.com/owner/my-skill/tree/v1.2.0"),
    ).toEqual({
      owner: "owner",
      repo: "my-skill",
      ref: "v1.2.0",
      packDir: "",
    });

    expect(parseGitHubSkillUrl("https://github.com/owner/my-skill.git")).toEqual({
      owner: "owner",
      repo: "my-skill",
      ref: "HEAD",
      packDir: "",
    });

    expect(
      buildGitHubTarballUrl({
        owner: "anthropics",
        repo: "skills",
        ref: "main",
        packDir: "skills/frontend-design",
      }),
    ).toBe("https://codeload.github.com/anthropics/skills/tar.gz/main");
  });

  it("rejects non-GitHub, non-HTTPS, blob, or traversal URLs", () => {
    expect(parseGitHubSkillUrl("")).toBeNull();
    expect(parseGitHubSkillUrl("http://github.com/a/b")).toBeNull();
    expect(parseGitHubSkillUrl("https://gitlab.com/a/b/tree/main/x")).toBeNull();
    expect(parseGitHubSkillUrl("https://github.com/a/b/blob/main/SKILL.md")).toBeNull();
    expect(parseGitHubSkillUrl("https://github.com/a/b/tree/main/../etc")).toBeNull();
  });
});
