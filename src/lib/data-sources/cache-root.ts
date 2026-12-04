/**
 * Shared cache-root resolution. See docs/data-sources.md.
 */

import * as path from "node:path";

import { getConfig } from "@/lib/config";
import { getDesktopDefaultCacheRoot } from "@/lib/constants/desktop-paths";

/**
 * Resolve the cache root. The `datasource.cache_root` config override
 * wins when non-empty; next is `<NANGO_USER_DATA_DIR>/cache/datasource`
 * (Desktop); otherwise `<cwd>/.cache/datasource/`.
 */
export function resolveCacheRoot(): string {
  const fromConfig = getConfig("datasource.cache_root", "");
  if (fromConfig.length > 0) return path.resolve(fromConfig);
  const fromDesktop = getDesktopDefaultCacheRoot();
  if (fromDesktop) return path.resolve(fromDesktop);
  return path.join(process.cwd(), ".cache", "datasource");
}
