/**
 * Electron main process entry and lifecycle orchestrator for Nango Desktop.
 *
 * Orchestrates:
 * 1. Single-instance lock (`requestSingleInstanceLock`) to prevent dual-boot `pgdata` corruption
 * 2. Bundled resource path resolution (`pg`, `node`, `standalone`, `duckdb-extensions`)
 * 3. OS-encrypted secret loading (`keyring.ts`) and dynamic port allocation (`port-finder.ts`)
 * 4. Portable PostgreSQL 18 startup -> Drizzle migration -> Next.js standalone startup
 * 5. Native folder-picker IPC (`dialog:selectFolder`), system tray, and ordered graceful shutdown
 *
 * See docs/desktop-architecture.md.
 */

import fs from "node:fs";
import path from "node:path";
import type {
  ElectronBrowserWindow,
  ElectronBrowserWindowConstructor,
  ElectronMainModule,
  ElectronTray,
} from "./electron-types";
import { loadOrCreateDesktopSecrets } from "./keyring";
import { resolveDesktopPorts } from "./port-finder";
import { PostgresManager } from "./postgres-manager";
import { IPC_CHANNELS } from "./preload";
import { ServerManager } from "./server-manager";
import { ensureStandaloneExtracted } from "./standalone-extractor";
import {
  bindCloseToTray,
  createSystemTray,
  refreshTrayMenu,
  showAndFocusMainWindow,
  type TrayMenuOptions,
} from "./tray";
import {
  buildGitHubReleaseUrl,
  type AutoUpdaterLike,
  DesktopUpdateController,
  type UpdateState,
} from "./updater";

/**
 * Resolve the starting directory for an OS folder picker.
 * If `candidatePath` does not exist, walks up to the nearest existing ancestor
 * directory before falling back to `fallbackDir`.
 */
export function resolveExistingDialogPath(
  candidatePath: string | undefined,
  fallbackDir: string,
): string {
  const trimmed = candidatePath?.trim();
  if (!trimmed) return fallbackDir;

  let current = path.resolve(trimmed);
  for (let depth = 0; depth < 64; depth++) {
    try {
      const stat = fs.statSync(current);
      if (stat.isDirectory()) return current;
    } catch {
      // Missing or inaccessible — walk up to parent.
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return fallbackDir;
}

export interface BundledResourcePaths {
  pgBinDir: string;
  bundledNodeBinDir: string;
  bundledNodeExe: string;
  standaloneDir: string;
  duckdbExtensionDir: string;
  trayIconPath: string;
}

/**
 * Resolve bundled `extraResources` paths for the current platform (`win32` vs POSIX).
 */
export function resolveBundledResourcePaths(
  resourcesPath: string,
  platform: NodeJS.Platform = process.platform,
): BundledResourcePaths {
  const isWin = platform === "win32";
  const bundledNodeBinDir = isWin
    ? path.join(resourcesPath, "node")
    : path.join(resourcesPath, "node", "bin");
  const bundledNodeExe = path.join(
    bundledNodeBinDir,
    isWin ? "node.exe" : "node",
  );

  return {
    pgBinDir: path.join(resourcesPath, "pg", "bin"),
    bundledNodeBinDir,
    bundledNodeExe,
    standaloneDir: path.join(resourcesPath, "standalone"),
    duckdbExtensionDir: path.join(resourcesPath, "duckdb-extensions"),
    trayIconPath: path.join(
      resourcesPath,
      "icons",
      isWin ? "tray.ico" : "trayTemplate.png",
    ),
  };
}

export interface DesktopCoordinatorDeps {
  electron: ElectronMainModule;
  resourcesPath: string;
  preloadPath?: string;
  autoUpdater?: AutoUpdaterLike;
  /** When set (`pnpm desktop:dev`), attach directly to an external Next.js dev server. */
  devServerUrl?: string;
}

function buildSplashDataUrl(version: string): string {
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0; height: 100%; background: #0b0d12; color: #e5e7eb;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    display: flex; align-items: center; justify-content: center;
    user-select: none; overflow: hidden;
    -webkit-app-region: drag;
  }
  .box { text-align: center; padding: 24px; }
  .title { font-size: 22px; font-weight: 600; letter-spacing: 0.4px; margin-bottom: 6px; }
  .ver { font-size: 12px; color: #9ca3af; margin-bottom: 18px; }
  .status { font-size: 13px; color: #cbd5e1; }
</style>
</head>
<body>
  <div class="box">
    <div class="title">Nango</div>
    <div class="ver">v${version}</div>
    <div id="status" class="status">Starting local services…</div>
  </div>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

interface SplashHandle {
  updateStatus(text: string): void;
  close(): void;
}

function createSplashWindow(
  BrowserWindow: ElectronBrowserWindowConstructor,
  version: string,
): SplashHandle | null {
  try {
    const splash = new BrowserWindow({
      width: 380,
      height: 220,
      frame: false,
      resizable: false,
      center: true,
      backgroundColor: "#0b0d12",
      show: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    splash.removeMenu?.();

    let loaded = false;
    let latestText: string | null = null;

    const applyStatus = (text: string) => {
      if (splash.isDestroyed()) return;
      try {
        void splash.webContents
          ?.executeJavaScript?.(
            `(() => { const el = document.getElementById("status"); if (el) el.textContent = ${JSON.stringify(text)}; })()`,
          )
          ?.catch(() => {});
      } catch {
        // Ignore splash update failures
      }
    };

    void splash
      .loadURL(buildSplashDataUrl(version))
      .then(() => {
        loaded = true;
        if (latestText !== null) {
          applyStatus(latestText);
        }
      })
      .catch(() => {});

    return {
      updateStatus(text: string) {
        latestText = text;
        if (loaded) {
          applyStatus(text);
        }
      },
      close() {
        if (!splash.isDestroyed()) {
          splash.close?.();
        }
      },
    };
  } catch {
    return null;
  }
}

export class DesktopAppCoordinator {
  private readonly electron: ElectronMainModule;
  private readonly resourcesPath: string;
  private readonly preloadPath: string;
  private readonly autoUpdater?: AutoUpdaterLike;
  private readonly devServerUrl?: string;

  private mainWindow: ElectronBrowserWindow | null = null;
  private tray: ElectronTray | null = null;
  private pgManager: PostgresManager | null = null;
  private serverManager: ServerManager | null = null;
  private updateController: DesktopUpdateController | null = null;
  private updateCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private isQuitting = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(deps: DesktopCoordinatorDeps) {
    this.electron = deps.electron;
    this.resourcesPath = deps.resourcesPath;
    this.preloadPath =
      deps.preloadPath ?? path.join(__dirname, "preload.js");
    this.autoUpdater = deps.autoUpdater;
    this.devServerUrl = deps.devServerUrl?.trim() || undefined;
  }

  getUpdateController(): DesktopUpdateController | null {
    return this.updateController;
  }

  /**
   * Entry point called immediately on main process launch.
   * Returns `false` if another instance already holds the single-instance lock.
   */
  async bootstrap(): Promise<boolean> {
    const { app } = this.electron;

    // QUIRK: Unsigned/ad-hoc macOS builds lack a stable Developer ID signature,
    // so Chromium's OSCrypt Keychain access prompts/fails across launches or
    // rebuilds and discards persisted session cookies. Must be set before
    // `app.whenReady()`; remove alongside `usePlaintextDarwinStorage` below
    // once signed with a Developer ID certificate.
    if (process.platform === "darwin") {
      app.commandLine?.appendSwitch("use-mock-keychain");
    }

    // SECURITY / CONTRACT: Acquire the single-instance lock before touching
    // `<userData>/pgdata` so a second launch can never race or corrupt the
    // embedded PostgreSQL data directory. Dev mode skips the lock because it
    // does not start embedded Postgres and should coexist with an installed app.
    if (!this.devServerUrl) {
      const gotLock = app.requestSingleInstanceLock();
      if (!gotLock) {
        app.quit();
        return false;
      }
    }

    app.on("second-instance", () => {
      showAndFocusMainWindow(this.mainWindow);
    });

    app.on("activate", () => {
      showAndFocusMainWindow(this.mainWindow);
    });

    app.on("before-quit", (event: unknown) => {
      if (this.isQuitting) return;
      if (
        event &&
        typeof event === "object" &&
        "preventDefault" in event &&
        typeof (event as { preventDefault?: () => void }).preventDefault ===
          "function"
      ) {
        (event as { preventDefault: () => void }).preventDefault();
      }
      void this.shutdownAndQuit();
    });

    await app.whenReady();
    try {
      if (this.devServerUrl) {
        await this.createDevWindow(this.devServerUrl);
      } else {
        await this.startServicesAndCreateWindow();
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const userDataDir = app.getPath("userData");
      const logsDir = path.join(userDataDir, "logs");
      this.electron.dialog.showErrorBox(
        "Nango Startup Failed",
        `${msg}\n\nIf the service exited unexpectedly, a local port may be in use or data directory permissions may be restricted.\nLogs directory: ${logsDir}`,
      );
      await this.shutdownAndQuit();
      return false;
    }
  }

  private async createDevWindow(devUrl: string): Promise<void> {
    const { app, BrowserWindow, shell } = this.electron;
    const documentsDir = app.getPath("documents");
    const workspaceDir =
      process.env.NANGO_DEFAULT_HOST_FILE_ROOT?.trim() ||
      path.join(documentsDir, "nango_space");

    this.registerIpcHandlers(workspaceDir);

    const win = new BrowserWindow({
      width: 1440,
      height: 900,
      minWidth: 1024,
      minHeight: 680,
      title: "Nango (Dev)",
      show: true,
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.removeMenu?.();
    bindReloadShortcuts(win, { allowDevTools: true });

    const devOrigin = new URL(devUrl).origin;
    const isHttpUrl = (url: string): boolean =>
      url.startsWith("http://") || url.startsWith("https://");
    win.webContents?.setWindowOpenHandler?.(({ url }) => {
      if (isHttpUrl(url)) {
        void shell.openExternal?.(url);
      }
      return { action: "deny" };
    });
    win.webContents?.on("will-navigate", (event, url) => {
      if (!url.startsWith(devOrigin)) {
        event.preventDefault();
        if (isHttpUrl(url)) {
          void shell.openExternal?.(url);
        }
      }
    });
    win.on("closed", () => {
      this.mainWindow = null;
      this.isQuitting = true;
      app.quit();
    });

    this.mainWindow = win;
    console.log(`[desktop] Opening window at ${devUrl}`);
    await win.loadURL(devUrl);
    if (!win.isDestroyed()) {
      win.show();
      win.focus();
    }
  }

  private async startServicesAndCreateWindow(): Promise<void> {
    const { app, BrowserWindow, Tray, Menu, dialog, shell, safeStorage } =
      this.electron;

    const appVersion = app.getVersion();
    const splashWin = createSplashWindow(BrowserWindow, appVersion);

    try {
      const userDataDir = app.getPath("userData");
      const documentsDir = app.getPath("documents");
      const workspaceDir = path.join(documentsDir, "nango_space");
      const logsDir = path.join(userDataDir, "logs");
      const pgDataDir = path.join(userDataDir, "pgdata");

      const bundled = resolveBundledResourcePaths(this.resourcesPath);

      splashWin?.updateStatus("Initializing secrets and ports…");
      // QUIRK: Unsigned/ad-hoc macOS builds trigger Keychain access prompts and
      // denials via Electron safeStorage; use mode-0600 disk storage on darwin
      // until signed with a Developer ID certificate.
      const usePlaintextDarwinStorage = process.platform === "darwin";
      const [secrets, ports] = await Promise.all([
        Promise.resolve().then(() =>
          loadOrCreateDesktopSecrets(
            userDataDir,
            usePlaintextDarwinStorage ? undefined : safeStorage,
          ),
        ),
        resolveDesktopPorts(),
      ]);
      if (this.isQuitting) return;

      const handleFatalServiceError = (err: Error) => {
        if (this.isQuitting) return;
        dialog.showErrorBox(
          "Nango Background Service Exited Unexpectedly",
          `${err.message}\n\nLogs directory: ${logsDir}`,
        );
        void shell.openPath(logsDir);
        void this.shutdownAndQuit();
      };

      this.pgManager = new PostgresManager({
        pgBinDir: bundled.pgBinDir,
        pgDataDir,
        pgPort: ports.pgPort,
        pgPassword: secrets.postgresPassword,
        onFatalExit: handleFatalServiceError,
      });

      splashWin?.updateStatus("Starting database and runtime…");
      const [standaloneDir] = await Promise.all([
        ensureStandaloneExtracted({
          userDataDir,
          resourcesPath: this.resourcesPath,
          appVersion,
        }),
        this.pgManager.start(),
      ]);
      if (this.isQuitting) return;

      splashWin?.updateStatus("Starting application server…");
      this.serverManager = new ServerManager({
        standaloneDir,
        appPort: ports.appPort,
        pgPort: ports.pgPort,
        betterAuthUrl: ports.betterAuthUrl,
        secrets,
        userDataDir,
        workspaceDir,
        bundledNodeExe: bundled.bundledNodeExe,
        duckdbExtensionDir: bundled.duckdbExtensionDir,
        appVersion,
        forceMigrate: this.pgManager.wasNewlyInitialized(),
        onFatalExit: handleFatalServiceError,
        onRestarted: () => {
          if (this.mainWindow && !this.mainWindow.isDestroyed()) {
            this.mainWindow.webContents?.reload();
          }
        },
      });
      await this.serverManager.start();
      if (this.isQuitting) return;

      this.registerIpcHandlers(workspaceDir);

      const win = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 1024,
        minHeight: 680,
        title: "Nango",
        show: false,
        webPreferences: {
          preload: this.preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      // Remove the default application menu bar (File/Edit/View/Window) on Windows/Linux
      win.removeMenu?.();
      bindReloadShortcuts(win);
      // SECURITY: Confine renderer navigation to the local app origin; open
      // external HTTP(S) links in the OS browser instead of an in-app window.
      const isHttpUrl = (url: string): boolean =>
        url.startsWith("http://") || url.startsWith("https://");
      win.webContents?.setWindowOpenHandler?.(({ url }) => {
        if (isHttpUrl(url)) {
          void shell.openExternal?.(url);
        }
        return { action: "deny" };
      });
      win.webContents?.on("will-navigate", (event, url) => {
        if (!url.startsWith(ports.betterAuthUrl)) {
          event.preventDefault();
          if (isHttpUrl(url)) {
            void shell.openExternal?.(url);
          }
        }
      });
      this.mainWindow = win;
      bindCloseToTray(win, () => this.isQuitting);

      const buildTrayOptions = (updateState?: UpdateState): TrayMenuOptions => ({
        workspaceDir,
        logsDir,
        shell,
        getMainWindow: () => this.mainWindow,
        onRequestQuit: () => {
          void this.shutdownAndQuit();
        },
        ...(this.updateController
          ? {
              updateState: updateState ?? this.updateController.getState(),
              onCheckForUpdates: () => {
                void this.handleManualUpdateCheck();
              },
              onTriggerUpdateAction: () => {
                void this.handleTrayUpdateAction();
              },
            }
          : {}),
      });

      if (this.autoUpdater) {
        this.updateController = new DesktopUpdateController({
          updater: this.autoUpdater,
          prepareForInstall: () => this.shutdownServicesOnly(),
          onStateChange: (nextState) => {
            if (this.tray) {
              refreshTrayMenu(this.tray, Menu, buildTrayOptions(nextState));
            }
            if (
              nextState.status === "downloaded" &&
              process.platform !== "darwin" &&
              !this.isQuitting
            ) {
              void this.promptInstallDownloadedUpdate(nextState.version);
            }
          },
        });
      }

      this.tray = createSystemTray({
        iconPath: bundled.trayIconPath,
        TrayClass: Tray,
        Menu,
        ...buildTrayOptions(),
      });

      splashWin?.updateStatus("Loading workspace…");
      await win.loadURL(ports.betterAuthUrl);
      if (this.isQuitting) {
        if (!win.isDestroyed()) {
          win.close?.();
        }
        return;
      }
      win.show();
      win.focus();
      splashWin?.close();

      if (this.updateController) {
        // Metadata-only check (`autoDownload = false`); downloads only begin
        // after an explicit click in the tray menu.
        const controller = this.updateController;
        this.updateCheckTimer = setTimeout(() => {
          this.updateCheckTimer = null;
          if (!this.isQuitting) {
            void controller.checkForUpdatesSafely();
          }
        }, 5_000);
        this.updateCheckTimer.unref?.();
      }
    } catch (err) {
      splashWin?.close();
      throw err;
    }
  }

  private registerIpcHandlers(defaultWorkspaceDir: string): void {
    const { app, dialog, ipcMain } = this.electron;

    ipcMain.handle(
      IPC_CHANNELS.SELECT_FOLDER,
      async (_event: unknown, rawArg?: unknown) => {
        const rawOpts =
          rawArg && typeof rawArg === "object"
            ? (rawArg as { title?: unknown; defaultPath?: unknown })
            : undefined;
        const title =
          typeof rawOpts?.title === "string" && rawOpts.title.trim().length > 0
            ? rawOpts.title.trim()
            : "Select Local Shared Folder (host.file.root)";
        const defaultPath = resolveExistingDialogPath(
          typeof rawOpts?.defaultPath === "string" ? rawOpts.defaultPath : undefined,
          defaultWorkspaceDir,
        );
        const result = await dialog.showOpenDialog(this.mainWindow, {
          title,
          defaultPath,
          properties: ["openDirectory", "createDirectory", "dontAddToRecent"],
        });
        if (result.canceled || result.filePaths.length === 0) {
          return null;
        }
        return result.filePaths[0] ?? null;
      },
    );

    ipcMain.handle(IPC_CHANNELS.GET_APP_VERSION, () => {
      return app.getVersion();
    });
  }

  private async handleManualUpdateCheck(): Promise<void> {
    if (!this.updateController) return;
    const state = await this.updateController.checkForUpdatesSafely();
    if (this.isQuitting) return;
    const { dialog } = this.electron;
    if (state.status === "up-to-date") {
      await dialog.showMessageBox?.(this.mainWindow, {
        type: "info",
        title: "Nango Updates",
        message: "You are on the latest version.",
        detail: `Current version: v${this.electron.app.getVersion()}`,
        buttons: ["OK"],
      });
    } else if (state.status === "available") {
      if (process.platform === "darwin") {
        const res = await dialog.showMessageBox?.(this.mainWindow, {
          type: "info",
          title: "Update Available",
          message: `Nango v${state.version} is available.`,
          detail: "Open GitHub Releases to download the latest macOS installer.",
          buttons: ["Open GitHub Releases", "Later"],
          defaultId: 0,
          cancelId: 1,
        });
        if (res?.response === 0) {
          void this.electron.shell.openExternal?.(
            buildGitHubReleaseUrl(state.version),
          );
        }
      } else {
        const res = await dialog.showMessageBox?.(this.mainWindow, {
          type: "info",
          title: "Update Available",
          message: `Nango v${state.version} is available.`,
          detail: "Download the update in the background now?",
          buttons: ["Download & Install", "Later"],
          defaultId: 0,
          cancelId: 1,
        });
        if (res?.response === 0) {
          void this.updateController.downloadUpdateSafely();
        }
      }
    } else if (state.status === "error") {
      await dialog.showMessageBox?.(this.mainWindow, {
        type: "warning",
        title: "Update Check Failed",
        message: "Could not check for updates.",
        detail: state.message,
        buttons: ["OK"],
      });
    }
  }

  private async handleTrayUpdateAction(): Promise<void> {
    if (!this.updateController) return;
    const state = this.updateController.getState();
    if (state.status === "available") {
      if (process.platform === "darwin") {
        void this.electron.shell.openExternal?.(
          buildGitHubReleaseUrl(state.version),
        );
      } else {
        void this.updateController.downloadUpdateSafely();
      }
    } else if (state.status === "downloaded") {
      await this.promptInstallDownloadedUpdate(state.version);
    }
  }

  private async promptInstallDownloadedUpdate(version: string): Promise<void> {
    if (!this.updateController || this.isQuitting) return;
    const { dialog } = this.electron;
    if (dialog.showMessageBox) {
      const res = await dialog.showMessageBox(this.mainWindow, {
        type: "info",
        title: "Update Ready to Install",
        message: `Nango v${version} has been downloaded.`,
        detail:
          "Restart Nango now to stop local services cleanly and install the update.",
        buttons: ["Restart & Install", "Later"],
        defaultId: 0,
        cancelId: 1,
      });
      if (res.response !== 0) return;
    }
    try {
      await this.updateController.installDownloadedUpdate();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      dialog.showErrorBox("Update Install Failed", msg);
    }
  }

  /**
   * Stop `server.js` and `postgres` cleanly and destroy the tray without calling
   * `app.quit()` (used by both `shutdownAndQuit` and `DesktopUpdateController.prepareForInstall`).
   */
  async shutdownServicesOnly(): Promise<void> {
    if (this.updateCheckTimer) {
      clearTimeout(this.updateCheckTimer);
      this.updateCheckTimer = null;
    }
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.isQuitting = true;
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      // Show indeterminate taskbar progress so the user gets immediate feedback
      // while server.js and PostgreSQL flush and exit.
      this.mainWindow.setProgressBar?.(2);
    }
    this.shutdownPromise = (async () => {
      try {
        if (this.mainWindow && !this.mainWindow.isDestroyed()) {
          await this.mainWindow.webContents?.session?.cookies?.flushStore();
        }
      } catch {
        // Ignore cookie flush errors during shutdown
      }

      try {
        if (this.serverManager) {
          await this.serverManager.stop();
        }
      } catch {
        // Ignore shutdown errors so Postgres still stops cleanly
      }

      try {
        if (this.pgManager) {
          await this.pgManager.stop();
        }
      } catch {
        // Ignore shutdown errors on final exit
      }

      if (this.tray) {
        this.tray.destroy();
        this.tray = null;
      }
    })();

    return this.shutdownPromise;
  }

  /**
   * Ordered graceful shutdown sequence:
   * 1. Stop Next.js `server.js` (triggers `mcpProviderPool.shutdown()` & `shutdownScheduler()`)
   * 2. Stop PostgreSQL 18 via `pg_ctl stop -D <pgdata> -m fast` so WAL flushes cleanly
   * 3. Destroy tray and quit Electron
   */
  async shutdownAndQuit(): Promise<void> {
    await this.shutdownServicesOnly();
    this.electron.app.quit();
  }
}

/**
 * Restore standard browser reload shortcuts (`F5`, `Ctrl+F5`, `Ctrl/Cmd+R`,
 * `Ctrl/Cmd+Shift+R`) after `win.removeMenu()` strips the default Electron menu.
 */
export function bindReloadShortcuts(
  win: ElectronBrowserWindow,
  opts?: { allowDevTools?: boolean },
): void {
  const wc = win.webContents;
  if (!wc) return;

  wc.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;

    const key = input.key.toLowerCase();
    const hasPrimaryModifier = Boolean(input.control || input.meta);

    if (
      opts?.allowDevTools &&
      (key === "f12" || (key === "i" && hasPrimaryModifier && input.shift && !input.alt))
    ) {
      event.preventDefault();
      wc.toggleDevTools?.();
      return;
    }

    // Hard reload (ignore cache): Ctrl+F5 or Ctrl/Cmd+Shift+R
    if (
      (key === "f5" && hasPrimaryModifier && !input.alt) ||
      (key === "r" && hasPrimaryModifier && input.shift && !input.alt)
    ) {
      event.preventDefault();
      wc.reloadIgnoringCache();
      return;
    }

    // Standard reload: F5 or Ctrl/Cmd+R
    if (
      (key === "f5" && !hasPrimaryModifier && !input.shift && !input.alt) ||
      (key === "r" && hasPrimaryModifier && !input.shift && !input.alt)
    ) {
      event.preventDefault();
      wc.reload();
    }
  });
}
