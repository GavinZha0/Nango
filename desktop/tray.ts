/**
 * System tray integration and background close-to-tray behavior for Nango Desktop.
 *
 * Keeping the Electron process resident in the system tray when the main window
 * is closed ensures in-process `schedule` jobs and asynchronous `entity_run`
 * tasks continue executing uninterrupted.
 *
 * See docs/desktop-architecture.md.
 */

import type {
  ElectronBrowserWindow,
  ElectronMenu,
  ElectronMenuItemConstructorOptions,
  ElectronShell,
  ElectronTray,
  ElectronTrayConstructor,
} from "./electron-types";
import type { UpdateState } from "./updater";

export interface TrayMenuOptions {
  workspaceDir: string;
  logsDir: string;
  shell: ElectronShell;
  getMainWindow: () => ElectronBrowserWindow | null;
  onRequestQuit: () => void;
  updateState?: UpdateState;
  onCheckForUpdates?: () => void;
  onTriggerUpdateAction?: () => void;
}

export interface TrayControllerOptions extends TrayMenuOptions {
  iconPath: string;
  TrayClass: ElectronTrayConstructor;
  Menu: ElectronMenu;
}

/**
 * Restore and focus the main window if it exists.
 */
export function showAndFocusMainWindow(
  win: ElectronBrowserWindow | null,
): void {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) {
    win.restore();
  }
  win.show();
  win.focus();
}

/**
 * Wire the main window's `close` event so clicking the window close button
 * hides the window to the system tray instead of terminating the background
 * Node/Postgres services while `isQuitting()` is false.
 */
export function bindCloseToTray(
  win: ElectronBrowserWindow,
  isQuitting: () => boolean,
): void {
  win.on("close", (event) => {
    if (!isQuitting()) {
      event.preventDefault();
      win.hide();
    }
  });
}

function buildUpdateMenuItem(
  opts: Pick<
    TrayMenuOptions,
    "updateState" | "onCheckForUpdates" | "onTriggerUpdateAction"
  >,
): ElectronMenuItemConstructorOptions | null {
  if (!opts.onCheckForUpdates && !opts.onTriggerUpdateAction) {
    return null;
  }

  const state: UpdateState = opts.updateState ?? { status: "idle" };

  switch (state.status) {
    case "checking":
      return {
        label: "Checking for Updates…",
        enabled: false,
      };
    case "available": {
      const label = `Update to v${state.version}`;
      return {
        label,
        enabled: true,
        click: () => {
          opts.onTriggerUpdateAction?.();
        },
      };
    }
    case "downloading": {
      const pct =
        state.percent !== undefined ? ` ${state.percent}%` : "";
      return {
        label: `Downloading (v${state.version})${pct}…`,
        enabled: false,
      };
    }
    case "downloaded":
      return {
        label: `Restart to Install v${state.version}`,
        enabled: true,
        click: () => {
          opts.onTriggerUpdateAction?.();
        },
      };
    case "up-to-date":
      return {
        label: "Check for Updates (Up to Date)",
        enabled: true,
        click: () => {
          opts.onCheckForUpdates?.();
        },
      };
    case "error":
      return {
        label: "Check for Updates (Retry)",
        enabled: true,
        click: () => {
          opts.onCheckForUpdates?.();
        },
      };
    case "idle":
    default:
      return {
        label: "Check for Updates…",
        enabled: true,
        click: () => {
          opts.onCheckForUpdates?.();
        },
      };
  }
}

/**
 * Build the tray context menu template.
 */
export function buildTrayMenuTemplate(
  opts: TrayMenuOptions,
): ElectronMenuItemConstructorOptions[] {
  const items: ElectronMenuItemConstructorOptions[] = [
    {
      label: "Open Nango",
      click: () => {
        showAndFocusMainWindow(opts.getMainWindow());
      },
    },
    {
      type: "separator",
    },
    {
      label: "Open Workspace Folder",
      click: () => {
        void opts.shell.openPath(opts.workspaceDir);
      },
    },
    {
      label: "Open Logs Folder",
      click: () => {
        void opts.shell.openPath(opts.logsDir);
      },
    },
  ];

  const updateItem = buildUpdateMenuItem(opts);
  if (updateItem) {
    items.push({ type: "separator" }, updateItem);
  }

  items.push(
    {
      type: "separator",
    },
    {
      label: "Quit Nango",
      click: () => {
        opts.onRequestQuit();
      },
    },
  );

  return items;
}

/**
 * Rebuild and apply the tray context menu (e.g. when update state changes).
 */
export function refreshTrayMenu(
  tray: ElectronTray,
  Menu: ElectronMenu,
  opts: TrayMenuOptions,
): void {
  const template = buildTrayMenuTemplate(opts);
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

/**
 * Create and configure the Nango Desktop system tray icon and context menu.
 */
export function createSystemTray(opts: TrayControllerOptions): ElectronTray {
  const tray = new opts.TrayClass(opts.iconPath);
  tray.setToolTip("Nango AI Agent Workspace");

  refreshTrayMenu(tray, opts.Menu, opts);

  tray.on("click", () => {
    showAndFocusMainWindow(opts.getMainWindow());
  });
  tray.on("double-click", () => {
    showAndFocusMainWindow(opts.getMainWindow());
  });

  return tray;
}
