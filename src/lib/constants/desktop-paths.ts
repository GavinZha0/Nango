import path from "node:path";

/** Relative subpaths under Desktop's `NANGO_USER_DATA_DIR` (mirrors `desktop/server-manager.ts`). */
export const DESKTOP_CACHE_SUBPATH = ["cache", "datasource"] as const;
export const DESKTOP_PYODIDE_SUBPATH = ["runtime", "pyodide"] as const;

export function getDesktopUserDataDir(): string | null {
  const dir = process.env.NANGO_USER_DATA_DIR?.trim();
  return dir && dir.length > 0 ? dir : null;
}

export function getDesktopDefaultCacheRoot(): string | null {
  const userDataDir = getDesktopUserDataDir();
  return userDataDir ? path.join(userDataDir, ...DESKTOP_CACHE_SUBPATH) : null;
}

export function getDesktopPyodideRuntimeDir(): string | null {
  const userDataDir = getDesktopUserDataDir();
  return userDataDir ? path.join(userDataDir, ...DESKTOP_PYODIDE_SUBPATH) : null;
}
