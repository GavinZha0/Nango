import { describe, expect, it } from "vitest";

import {
  MCP_MARKET_CATALOG,
  MCP_MARKET_CATEGORIES,
  filterMarketCatalog,
} from "@/lib/mcp/market-catalog";
import { alphabeticCompare } from "@/lib/utils/sort";

describe("mcp/market-catalog", () => {
  it("loads a valid non-empty curated catalog with unique ids sorted alphabetically", () => {
    expect(MCP_MARKET_CATALOG.length).toBeGreaterThanOrEqual(10);
    expect(MCP_MARKET_CATEGORIES[0]).toBe("All");

    const names = MCP_MARKET_CATALOG.map((item) => item.name);
    expect(names).toEqual([...names].sort(alphabeticCompare));

    const categories = MCP_MARKET_CATEGORIES.slice(1);
    expect(categories).toEqual([...categories].sort(alphabeticCompare));

    const ids = new Set<string>();
    for (const item of MCP_MARKET_CATALOG) {
      expect(item.id.trim().length).toBeGreaterThan(0);
      expect(ids.has(item.id)).toBe(false);
      ids.add(item.id);

      expect(item.name.trim().length).toBeGreaterThan(0);
      expect(item.description.trim().length).toBeGreaterThan(0);
      if (item.type === "stdio") {
        expect(item.command?.trim().length).toBeGreaterThan(0);
      } else {
        expect(item.url?.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("filters by query and category and preserves alphabetical order", () => {
    const browserItems = filterMarketCatalog(MCP_MARKET_CATALOG, "", "Browser");
    expect(browserItems.length).toBeGreaterThanOrEqual(2);
    expect(browserItems.every((i) => i.category === "Browser")).toBe(true);
    expect(browserItems.map((i) => i.name)).toEqual(
      browserItems.map((i) => i.name).sort(alphabeticCompare),
    );

    const searchPlaywright = filterMarketCatalog(
      MCP_MARKET_CATALOG,
      "playwright",
      "All",
    );
    expect(searchPlaywright.map((i) => i.id)).toEqual(["playwright"]);

    const crossFilter = filterMarketCatalog(
      MCP_MARKET_CATALOG,
      "playwright",
      "Data",
    );
    expect(crossFilter).toHaveLength(0);

    // Unsorted custom input is still returned in alphabetical order
    const reversed = [...MCP_MARKET_CATALOG].reverse();
    expect(filterMarketCatalog(reversed, "").map((i) => i.name)).toEqual(
      MCP_MARKET_CATALOG.map((i) => i.name),
    );
  });
});
