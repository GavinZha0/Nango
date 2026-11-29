import { alphabeticCompare } from "@/lib/utils/sort";

import rawCatalog from "./market-catalog.json";

export interface SkillMarketItem {
  id: string;
  name: string;
  category: string;
  description: string;
  url: string;
  setupHint?: string;
}

export const SKILL_MARKET_CATALOG: readonly SkillMarketItem[] = [
  ...(rawCatalog as SkillMarketItem[]),
].sort((a, b) => alphabeticCompare(a.name, b.name));

const BY_ID: ReadonlyMap<string, SkillMarketItem> = new Map(
  SKILL_MARKET_CATALOG.map((item) => [item.id, item]),
);

export function findSkillMarketItem(id: string): SkillMarketItem | null {
  return BY_ID.get(id) ?? null;
}

/**
 * Filter curated skill market items by search query, sorted alphabetically by
 * skill name.
 */
export function filterSkillMarketCatalog(
  items: readonly SkillMarketItem[],
  query: string,
): SkillMarketItem[] {
  const normalizedQuery = query.trim().toLowerCase();
  return items
    .filter((item) => {
      if (!normalizedQuery) return true;
      return (
        item.name.toLowerCase().includes(normalizedQuery)
        || item.description.toLowerCase().includes(normalizedQuery)
        || item.category.toLowerCase().includes(normalizedQuery)
        || (item.setupHint?.toLowerCase().includes(normalizedQuery) ?? false)
      );
    })
    .sort((a, b) => alphabeticCompare(a.name, b.name));
}
