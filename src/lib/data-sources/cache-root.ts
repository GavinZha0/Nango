/**
 * Shared cache-root resolution. See docs/data-sources.md.
 */

import * as path from "node:path";

import { getDesktopDefaultCacheRoot } from "@/lib/constants/desktop-paths";

/**
 * Resolve the cache root: `<NANGO_USER_DATA_DIR>/cache/datasource` on
 * Desktop, otherwise `<cwd>/.cache/datasource/`.
 */
export function resolveCacheRoot(): string {
  const fromDesktop = getDesktopDefaultCacheRoot();
  if (fromDesktop) return path.resolve(fromDesktop);
  return path.join(process.cwd(), ".cache", "datasource");
}
