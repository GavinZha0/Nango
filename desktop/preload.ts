/**
 * Electron preload script for Nango Desktop.
 *
 * Safely exposes a minimal IPC surface (`window.nangoDesktop`) to the renderer
 * under `contextIsolation: true` and `nodeIntegration: false`. Matches the
 * `window.nangoDesktop?.selectFolder` contract consumed by `ConfigManagement.tsx`.
 *
 * See docs/desktop-architecture.md.
 */

import type {
  ElectronContextBridge,
  ElectronIpcRenderer,
  ElectronWebUtils,
} from "./electron-types";

export const IPC_CHANNELS = {
  SELECT_FOLDER: "dialog:selectFolder",
  GET_APP_VERSION: "app:getVersion",
} as const;

export interface SelectFolderOptions {
  title?: string;
  defaultPath?: string;
}

export interface NangoDesktopBridge {
  /** Open the native OS folder picker and resolve to the chosen path (or null if cancelled). */
  selectFolder: (options?: SelectFolderOptions) => Promise<string | null>;
  /** Return the Nango Desktop application version string. */
  getAppVersion: () => Promise<string>;
  /** Resolve a dropped/selected DOM File object to its real local host path (Electron webUtils). */
  getPathForFile: (file: unknown) => string | null;
}

/**
 * Construct the `window.nangoDesktop` bridge object backed by `ipcRenderer.invoke`.
 */
export function createPreloadBridge(
  ipcRenderer: ElectronIpcRenderer,
  webUtils?: ElectronWebUtils,
): NangoDesktopBridge {
  return {
    selectFolder: async (options?: SelectFolderOptions): Promise<string | null> => {
      const payload =
        options && (options.title || options.defaultPath)
          ? {
              ...(typeof options.title === "string" && options.title.trim().length > 0
                ? { title: options.title.trim() }
                : {}),
              ...(typeof options.defaultPath === "string" &&
              options.defaultPath.trim().length > 0
                ? { defaultPath: options.defaultPath.trim() }
                : {}),
            }
          : undefined;
      const result = payload
        ? await ipcRenderer.invoke(IPC_CHANNELS.SELECT_FOLDER, payload)
        : await ipcRenderer.invoke(IPC_CHANNELS.SELECT_FOLDER);
      return typeof result === "string" && result.trim().length > 0
        ? result
        : null;
    },
    getAppVersion: async (): Promise<string> => {
      const result = await ipcRenderer.invoke(IPC_CHANNELS.GET_APP_VERSION);
      return typeof result === "string" ? result : "";
    },
    getPathForFile: (file: unknown): string | null => {
      if (!webUtils || typeof webUtils.getPathForFile !== "function") {
        return null;
      }
      try {
        const resolved = webUtils.getPathForFile(file);
        return typeof resolved === "string" && resolved.trim().length > 0
          ? resolved.trim()
          : null;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Register `window.nangoDesktop` via `contextBridge.exposeInMainWorld`.
 */
export function registerPreloadBridge(
  contextBridge: ElectronContextBridge,
  ipcRenderer: ElectronIpcRenderer,
  webUtils?: ElectronWebUtils,
): NangoDesktopBridge {
  const bridge = createPreloadBridge(ipcRenderer, webUtils);
  contextBridge.exposeInMainWorld(
    "nangoDesktop",
    bridge as unknown as Record<string, unknown>,
  );
  return bridge;
}

// QUIRK: Electron's sandboxed preload environment (`sandbox: true`) only
// permits `require("electron")` and forbids relative filesystem `require("./...")`.
// Keeping `preload.ts` free of runtime imports ensures `desktop/dist/preload.js`
// is self-contained and executes directly inside the sandboxed renderer preload.
if (
  typeof process !== "undefined" &&
  (process as NodeJS.Process & { type?: string }).type === "renderer"
) {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron") as {
      contextBridge?: ElectronContextBridge;
      ipcRenderer?: ElectronIpcRenderer;
      webUtils?: ElectronWebUtils;
    };
    if (electron?.contextBridge && electron?.ipcRenderer) {
      registerPreloadBridge(
        electron.contextBridge,
        electron.ipcRenderer,
        electron.webUtils,
      );
    }
  } catch {
    // Ignore when imported outside an Electron preload context
  }
}
