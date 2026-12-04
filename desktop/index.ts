/**
 * Runtime Electron main-process bootstrap entry (`package.json` -> `"main": "desktop/dist/index.js"`).
 *
 * Bridges the runtime `electron` module (and optional `electron-updater`) into
 * `DesktopAppCoordinator` and invokes `bootstrap()`.
 *
 * See docs/desktop-architecture.md.
 */

/* eslint-disable @typescript-eslint/no-require-imports */
import path from "node:path";
import type { ElectronMainModule } from "./electron-types";
import { DesktopAppCoordinator } from "./main";
import type { AutoUpdaterLike } from "./updater";

function loadOptionalAutoUpdater(): AutoUpdaterLike | undefined {
  try {
    const mod = require("electron-updater") as { autoUpdater?: AutoUpdaterLike };
    return mod?.autoUpdater;
  } catch {
    return undefined;
  }
}

function parseDevServerUrl(argv: readonly string[]): string | undefined {
  const flag = argv.find((arg) => arg.startsWith("--dev-url="));
  const value = flag?.slice("--dev-url=".length).trim();
  return value || undefined;
}

export function launchDesktopApp(): Promise<boolean> {
  const electron = require("electron") as ElectronMainModule;
  const resourcesPath =
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ??
    path.resolve(__dirname, "..", "resources");

  const devServerUrl = parseDevServerUrl(process.argv);
  if (devServerUrl) {
    console.log(`[desktop] Bootstrapping in dev mode (${devServerUrl})…`);
  }

  const coordinator = new DesktopAppCoordinator({
    electron,
    resourcesPath,
    preloadPath: path.join(__dirname, "preload.js"),
    autoUpdater: devServerUrl ? undefined : loadOptionalAutoUpdater(),
    devServerUrl,
  });

  return coordinator.bootstrap();
}

// QUIRK: Electron's internal `browser_init` does not always set
// `require.main === module` across Electron versions when loading the app
// entry. Checking `process.versions.electron` ensures the main process always
// boots while keeping this module safely importable in Node/Vitest unit tests.
if (require.main === module || Boolean(process.versions.electron)) {
  launchDesktopApp().catch((err) => {
    console.error("[desktop] Fatal launch error:", err);
    process.exit(1);
  });
}
