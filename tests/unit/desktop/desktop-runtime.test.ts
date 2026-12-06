import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  generateDesktopSecrets,
  isValidDesktopSecrets,
  loadOrCreateDesktopSecrets,
  type SafeStorageAdapter,
} from "../../../desktop/keyring";
import {
  DesktopAppCoordinator,
  resolveBundledResourcePaths,
  resolveExistingDialogPath,
} from "../../../desktop/main";
import {
  findAvailablePort,
  isPortAvailable,
  resolveDesktopPorts,
} from "../../../desktop/port-finder";
import {
  cleanStalePostmasterPid,
  DEFAULT_PG_READY_TIMEOUT_MS,
  parsePostmasterPid,
  verifyPgVersion,
} from "../../../desktop/postgres-manager";
import {
  IPC_CHANNELS,
  registerPreloadBridge,
} from "../../../desktop/preload";
import {
  buildDesktopServerEnv,
  computeBackoffDelayMs,
  DEFAULT_SERVER_READY_TIMEOUT_MS,
  ensureDesktopWritableDirs,
  mergePathEntries,
  resolveDesktopHostPath,
} from "../../../desktop/server-manager";
import {
  bindCloseToTray,
  buildTrayMenuTemplate,
  showAndFocusMainWindow,
} from "../../../desktop/tray";

describe("desktop/port-finder", () => {
  it("detects occupied ports and advances to the next free port", async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => {
      blocker.listen(0, "127.0.0.1", () => resolve());
    });
    const address = blocker.address() as net.AddressInfo;
    const occupiedPort = address.port;

    try {
      expect(await isPortAvailable(occupiedPort, "127.0.0.1")).toBe(false);
      const nextFree = await findAvailablePort(occupiedPort, {
        host: "127.0.0.1",
        maxAttempts: 20,
      });
      expect(nextFree).toBeGreaterThan(occupiedPort);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("allocates non-overlapping pgPort and appPort with matching BETTER_AUTH_URL", async () => {
    const allocation = await resolveDesktopPorts({
      preferredPgPort: 25432,
      preferredAppPort: 25432,
      host: "127.0.0.1",
    });

    expect(allocation.pgPort).not.toBe(allocation.appPort);
    expect(allocation.betterAuthUrl).toBe(
      `http://127.0.0.1:${allocation.appPort}`,
    );
  });
});

describe("desktop/keyring", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nango-desktop-keyring-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("generates valid desktop secrets and persists encrypted payload via safeStorage", () => {
    const fakeSafeStorage: SafeStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) =>
        Buffer.from(plain.split("").reverse().join(""), "utf8"),
      decryptString: (buf) =>
        buf.toString("utf8").split("").reverse().join(""),
    };

    const first = loadOrCreateDesktopSecrets(tmpDir, fakeSafeStorage);
    expect(isValidDesktopSecrets(first)).toBe(true);
    expect(first.credentialEncryptionKeyring).toMatch(/^k1=[0-9a-f]{64}$/);

    // Verify secrets.bin on disk does not contain plaintext keyring
    const rawDisk = fs.readFileSync(path.join(tmpDir, "secrets.bin"), "utf8");
    expect(rawDisk).not.toContain(first.credentialEncryptionKeyring);

    // Second call reloads identical secrets
    const second = loadOrCreateDesktopSecrets(tmpDir, fakeSafeStorage);
    expect(second).toEqual(first);
  });

  it("migrates legacy secrets.bin with v1: prefix to k1= format cleanly", () => {
    const fakeSafeStorage: SafeStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(plain, "utf8"),
      decryptString: (buf) => buf.toString("utf8"),
    };

    const legacyPayload = {
      credentialEncryptionKeyring: `v1:${"a".repeat(64)}`,
      betterAuthSecret: "b".repeat(32),
      postgresPassword: "c".repeat(16),
    };
    const envelope = {
      version: 1,
      encrypted: true,
      payloadBase64: Buffer.from(JSON.stringify(legacyPayload), "utf8").toString("base64"),
    };
    fs.writeFileSync(path.join(tmpDir, "secrets.bin"), JSON.stringify(envelope));

    const loaded = loadOrCreateDesktopSecrets(tmpDir, fakeSafeStorage);
    expect(loaded.credentialEncryptionKeyring).toBe(`k1=${"a".repeat(64)}`);
    expect(isValidDesktopSecrets(loaded)).toBe(true);
  });

  it("fails closed if secrets.bin was encrypted with safeStorage but decryption is unavailable", () => {
    const encryptingStorage: SafeStorageAdapter = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(plain, "utf8"),
      decryptString: (buf) => buf.toString("utf8"),
    };
    loadOrCreateDesktopSecrets(tmpDir, encryptingStorage);

    const unavailableStorage: SafeStorageAdapter = {
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => "",
    };

    expect(() =>
      loadOrCreateDesktopSecrets(tmpDir, unavailableStorage),
    ).toThrow(/safeStorage decryption is currently unavailable/);
  });

  it("falls back to mode-0600 plaintext keyring with a warning when safeStorage is unavailable", () => {
    const unavailableStorage: SafeStorageAdapter = {
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => "",
    };

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const first = loadOrCreateDesktopSecrets(tmpDir, unavailableStorage);
      expect(isValidDesktopSecrets(first)).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("OS safeStorage encryption is unavailable"),
      );

      const second = loadOrCreateDesktopSecrets(tmpDir, unavailableStorage);
      expect(second).toEqual(first);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Loading unencrypted secrets.bin fallback"),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("desktop/postgres-manager helpers", () => {
  let tmpPgDir: string;

  beforeEach(() => {
    tmpPgDir = fs.mkdtempSync(path.join(os.tmpdir(), "nango-desktop-pg-"));
  });

  afterEach(() => {
    fs.rmSync(tmpPgDir, { recursive: true, force: true });
  });

  it("parses postmaster.pid first line and cleans up stale lock files", () => {
    expect(
      parsePostmasterPid("43210\n/var/lib/postgresql/data\n1700000000\n5432\n"),
    ).toBe(43210);
    expect(parsePostmasterPid("invalid-pid\n")).toBeNull();

    const pidFile = path.join(tmpPgDir, "postmaster.pid");
    fs.writeFileSync(pidFile, "99999\n/pgdata\n", "utf8");

    // Dead PID -> removes postmaster.pid and returns true
    const cleaned = cleanStalePostmasterPid(tmpPgDir, () => false);
    expect(cleaned).toBe(true);
    expect(fs.existsSync(pidFile)).toBe(false);

    // Live PID -> throws error and preserves postmaster.pid
    fs.writeFileSync(pidFile, "88888\n/pgdata\n", "utf8");
    expect(() => cleanStalePostmasterPid(tmpPgDir, () => true)).toThrow(
      /PostgreSQL postmaster \(PID 88888\) is already running/,
    );
    expect(fs.existsSync(pidFile)).toBe(true);
  });

  it("validates PG_VERSION against expected major version 18", () => {
    expect(() => verifyPgVersion(tmpPgDir)).toThrow(/Missing PG_VERSION/);

    fs.writeFileSync(path.join(tmpPgDir, "PG_VERSION"), "18\n", "utf8");
    expect(() => verifyPgVersion(tmpPgDir)).not.toThrow();

    fs.writeFileSync(path.join(tmpPgDir, "PG_VERSION"), "16\n", "utf8");
    expect(() => verifyPgVersion(tmpPgDir)).toThrow(
      /Incompatible PostgreSQL data directory version.*found PG_VERSION=16, expected 18/,
    );
  });
});

describe("desktop/server-manager helpers", () => {
  let tmpUserDir: string;

  beforeEach(() => {
    tmpUserDir = fs.mkdtempSync(path.join(os.tmpdir(), "nango-desktop-srv-"));
  });

  afterEach(() => {
    fs.rmSync(tmpUserDir, { recursive: true, force: true });
  });

  it("creates writable directories and builds complete desktop server environment", () => {
    const workspaceDir = path.join(tmpUserDir, "nango_space");
    const dirs = ensureDesktopWritableDirs({
      userDataDir: tmpUserDir,
      workspaceDir,
    });

    expect(fs.existsSync(dirs.workspaceDir)).toBe(true);
    expect(fs.existsSync(dirs.playwrightOutputDir)).toBe(true);
    expect(dirs.playwrightOutputDir).toBe(path.join(workspaceDir, "playwright"));
    expect(fs.existsSync(dirs.datasourceCacheDir)).toBe(true);
    expect(fs.existsSync(dirs.wasmRuntimeDir)).toBe(true);
    expect(fs.existsSync(dirs.logsDir)).toBe(true);

    const secrets = generateDesktopSecrets();
    const env = buildDesktopServerEnv({
      appPort: 9305,
      pgPort: 15433,
      betterAuthUrl: "http://127.0.0.1:9305",
      secrets,
      userDataDir: tmpUserDir,
      workspaceDir,
      duckdbExtensionDir: "/resources/duckdb-extensions",
      baseEnv: { PATH: "/usr/bin" },
    });

    expect(env.NANGO_DESKTOP).toBe("1");
    expect(env.NO_HTTPS).toBe("1");
    expect(env.COPILOTKIT_TELEMETRY_DISABLED).toBe("true");
    expect(env.NEXT_TELEMETRY_DISABLED).toBe("1");
    expect(env.PORT).toBe("9305");
    expect(env.BETTER_AUTH_URL).toBe("http://127.0.0.1:9305");
    expect(env.POSTGRES_PORT).toBe("15433");
    expect(env.CREDENTIAL_ENCRYPTION_KEYRING).toBe(
      secrets.credentialEncryptionKeyring,
    );
    expect(env.CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID).toBe("k1");
    expect(env.NANGO_USER_DATA_DIR).toBe(tmpUserDir);
    expect(env.NANGO_DEFAULT_HOST_FILE_ROOT).toBe(workspaceDir);
    expect(env.NANGO_DUCKDB_EXTENSION_DIR).toBe("/resources/duckdb-extensions");
    expect(DEFAULT_PG_READY_TIMEOUT_MS).toBe(60_000);
    expect(DEFAULT_SERVER_READY_TIMEOUT_MS).toBe(60_000);
  });

  it("computes exponential crash backoff delays (1s -> 2s -> 4s)", () => {
    expect(computeBackoffDelayMs(1)).toBe(1000);
    expect(computeBackoffDelayMs(2)).toBe(2000);
    expect(computeBackoffDelayMs(3)).toBe(4000);
  });

  it("merges login shell PATH and common host bin dirs with platform-aware deduplication", () => {
    expect(
      mergePathEntries(
        "C:\\Windows\\System32;C:\\Users\\me\\.local\\bin",
        ["c:\\users\\me\\.local\\bin", "C:\\Program Files\\Git\\cmd"],
        "win32",
      ),
    ).toBe("C:\\Windows\\System32;C:\\Users\\me\\.local\\bin;C:\\Program Files\\Git\\cmd");

    const macPath = resolveDesktopHostPath({
      existingPath: "/usr/bin:/bin",
      loginShellPath: "/opt/homebrew/bin:/Users/me/.nvm/bin:/usr/bin",
      platform: "darwin",
      env: { HOME: "/Users/me" },
      exists: (p) => p === "/opt/homebrew/bin" || p === "/Users/me/.local/bin",
    });
    expect(macPath).toBe(
      "/usr/bin:/bin:/opt/homebrew/bin:/Users/me/.nvm/bin:/Users/me/.local/bin",
    );
  });
});

describe("desktop/preload, tray & main coordinator", () => {
  it("exposes window.nangoDesktop via contextBridge and routes selectFolder IPC", async () => {
    const exposed: Record<string, unknown> = {};
    const invokeMock = vi.fn(async (channel: string) => {
      if (channel === IPC_CHANNELS.SELECT_FOLDER) return "D:\\nango_space";
      if (channel === IPC_CHANNELS.GET_APP_VERSION) return "1.0.0";
      return null;
    });

    const bridge = registerPreloadBridge(
      {
        exposeInMainWorld: (key, api) => {
          exposed[key] = api;
        },
      },
      { invoke: invokeMock },
      { getPathForFile: (f: unknown) => (f as { _p?: string })._p ?? "" },
    );

    expect(exposed.nangoDesktop).toBeDefined();
    expect(await bridge.selectFolder()).toBe("D:\\nango_space");
    expect(bridge.getPathForFile({ _p: "C:\\Users\\me\\report.pdf" })).toBe(
      "C:\\Users\\me\\report.pdf",
    );
    expect(bridge.getPathForFile({})).toBeNull();
    expect(
      await bridge.selectFolder({
        title: "Select Skill Folder",
        defaultPath: "D:\\skills\\demo",
      }),
    ).toBe("D:\\nango_space");
    expect(invokeMock).toHaveBeenCalledWith(IPC_CHANNELS.SELECT_FOLDER, {
      title: "Select Skill Folder",
      defaultPath: "D:\\skills\\demo",
    });
    expect(await bridge.getAppVersion()).toBe("1.0.0");
  });

  it("resolves existing folder or walks up to nearest existing parent in resolveExistingDialogPath", () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "nango-dialog-path-"));
    const childDir = path.join(baseDir, "skills", "alpha");
    fs.mkdirSync(childDir, { recursive: true });
    const fallbackDir = path.join(baseDir, "fallback");

    try {
      // Exact existing directory
      expect(resolveExistingDialogPath(childDir, fallbackDir)).toBe(childDir);

      // Missing leaf -> falls back to nearest existing ancestor
      const missingLeaf = path.join(baseDir, "skills", "deleted-skill", "nested");
      expect(resolveExistingDialogPath(missingLeaf, fallbackDir)).toBe(
        path.join(baseDir, "skills"),
      );

      // Empty input -> fallbackDir
      expect(resolveExistingDialogPath("", fallbackDir)).toBe(fallbackDir);
      expect(resolveExistingDialogPath(undefined, fallbackDir)).toBe(fallbackDir);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("intercepts window close to hide to tray while not quitting", () => {
    let closeHandler: ((event: { preventDefault(): void }) => void) | null =
      null;
    const hideMock = vi.fn();
    const showMock = vi.fn();
    const focusMock = vi.fn();
    const restoreMock = vi.fn();

    const fakeWin = {
      loadURL: vi.fn(async () => {}),
      show: showMock,
      hide: hideMock,
      focus: focusMock,
      isMinimized: () => true,
      restore: restoreMock,
      isDestroyed: () => false,
      on: (_event: "close" | "closed", listener: (e: { preventDefault(): void }) => void) => {
        closeHandler = listener;
      },
    };

    let quitting = false;
    bindCloseToTray(fakeWin, () => quitting);

    const preventDefault1 = vi.fn();
    closeHandler!({ preventDefault: preventDefault1 });
    expect(preventDefault1).toHaveBeenCalledTimes(1);
    expect(hideMock).toHaveBeenCalledTimes(1);

    // When quitting is true, close is allowed through
    quitting = true;
    const preventDefault2 = vi.fn();
    closeHandler!({ preventDefault: preventDefault2 });
    expect(preventDefault2).not.toHaveBeenCalled();

    showAndFocusMainWindow(fakeWin);
    expect(restoreMock).toHaveBeenCalledTimes(1);
    expect(showMock).toHaveBeenCalledTimes(1);
    expect(focusMock).toHaveBeenCalledTimes(1);

    const menuItems = buildTrayMenuTemplate({
      workspaceDir: "/workspace",
      logsDir: "/logs",
      shell: { openPath: vi.fn(async () => "") },
      getMainWindow: () => fakeWin,
      onRequestQuit: vi.fn(),
    });
    expect(menuItems.length).toBe(6);

    const onCheck = vi.fn();
    const onAction = vi.fn();
    const availableItems = buildTrayMenuTemplate({
      workspaceDir: "/workspace",
      logsDir: "/logs",
      shell: { openPath: vi.fn(async () => "") },
      getMainWindow: () => fakeWin,
      onRequestQuit: vi.fn(),
      updateState: { status: "available", version: "0.43.0" },
      onCheckForUpdates: onCheck,
      onTriggerUpdateAction: onAction,
    });
    const updateItem = availableItems.find((i) =>
      i.label?.includes("0.43.0"),
    );
    expect(updateItem?.label).toBe("Update to v0.43.0");
    updateItem?.click?.();
    expect(onAction).toHaveBeenCalledTimes(1);

    const downloadingItems = buildTrayMenuTemplate({
      workspaceDir: "/workspace",
      logsDir: "/logs",
      shell: { openPath: vi.fn(async () => "") },
      getMainWindow: () => fakeWin,
      onRequestQuit: vi.fn(),
      updateState: { status: "downloading", version: "0.43.0", percent: 40 },
      onCheckForUpdates: onCheck,
      onTriggerUpdateAction: onAction,
    });
    const downloadingItem = downloadingItems.find((i) =>
      i.label?.includes("Downloading"),
    );
    expect(downloadingItem?.enabled).toBe(false);
    expect(downloadingItem?.label).toBe("Downloading (v0.43.0) 40%…");
  });

  it("resolves platform-specific bundled resource paths and enforces single-instance lock", async () => {
    const winPaths = resolveBundledResourcePaths("C:\\Program Files\\Nango\\resources", "win32");
    expect(winPaths.bundledNodeExe).toContain("node.exe");

    const macPaths = resolveBundledResourcePaths("/Applications/Nango.app/Contents/Resources", "darwin");
    expect(macPaths.bundledNodeExe).toBe(
      path.join("/Applications/Nango.app/Contents/Resources", "node", "bin", "node"),
    );

    const quitMock = vi.fn();
    const coordinator = new DesktopAppCoordinator({
      resourcesPath: "/resources",
      electron: {
        app: {
          requestSingleInstanceLock: () => false,
          quit: quitMock,
          getVersion: () => "1.0.0",
          getPath: () => "/tmp",
          whenReady: async () => {},
          on: vi.fn(),
        },
        BrowserWindow: vi.fn() as unknown as never,
        Tray: vi.fn() as unknown as never,
        Menu: { buildFromTemplate: vi.fn() },
        dialog: { showOpenDialog: vi.fn(), showErrorBox: vi.fn() },
        shell: { openPath: vi.fn(async () => "") },
        ipcMain: { handle: vi.fn() },
        safeStorage: {
          isEncryptionAvailable: () => false,
          encryptString: () => Buffer.alloc(0),
          decryptString: () => "",
        },
      },
    });

    const started = await coordinator.bootstrap();
    expect(started).toBe(false);
    expect(quitMock).toHaveBeenCalledTimes(1);
  });

  it("catches startup errors in bootstrap(), displays showErrorBox, and shuts down cleanly", async () => {
    const tmpUserData = fs.mkdtempSync(
      path.join(os.tmpdir(), "nango-desktop-boot-err-"),
    );
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });
    try {
      const quitMock = vi.fn();
      const showErrorBoxMock = vi.fn();
      const coordinator = new DesktopAppCoordinator({
        resourcesPath: "/resources",
        electron: {
          app: {
            requestSingleInstanceLock: () => true,
            quit: quitMock,
            getVersion: () => "1.0.0",
            getPath: () => tmpUserData,
            whenReady: async () => {},
            on: vi.fn(),
          },
          BrowserWindow: vi.fn() as unknown as never,
          Tray: vi.fn() as unknown as never,
          Menu: { buildFromTemplate: vi.fn() },
          dialog: {
            showOpenDialog: vi.fn(),
            showErrorBox: showErrorBoxMock,
          },
          shell: { openPath: vi.fn(async () => "") },
          ipcMain: { handle: vi.fn() },
          safeStorage: {
            isEncryptionAvailable: () => false,
            encryptString: () => Buffer.alloc(0),
            decryptString: () => "",
          },
        },
      });

      const started = await coordinator.bootstrap();
      expect(started).toBe(false);
      expect(showErrorBoxMock).toHaveBeenCalledWith(
        "Nango Startup Failed",
        expect.stringContaining("standalone.tar"),
      );
      expect(quitMock).toHaveBeenCalledTimes(1);
    } finally {
      if (originalPlatform) {
        Object.defineProperty(process, "platform", originalPlatform);
      }
      fs.rmSync(tmpUserData, { recursive: true, force: true });
    }
  });

  it("uses plaintext keyring fallback on darwin when safeStorage is unavailable", async () => {
    const tmpUserData = fs.mkdtempSync(
      path.join(os.tmpdir(), "nango-desktop-darwin-keyring-"),
    );
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", {
      value: "darwin",
      configurable: true,
    });
    try {
      const quitMock = vi.fn();
      const showErrorBoxMock = vi.fn();
      const coordinator = new DesktopAppCoordinator({
        resourcesPath: "/resources",
        electron: {
          app: {
            requestSingleInstanceLock: () => true,
            quit: quitMock,
            getVersion: () => "1.0.0",
            getPath: () => tmpUserData,
            whenReady: async () => {},
            on: vi.fn(),
          },
          BrowserWindow: vi.fn() as unknown as never,
          Tray: vi.fn() as unknown as never,
          Menu: { buildFromTemplate: vi.fn() },
          dialog: {
            showOpenDialog: vi.fn(),
            showErrorBox: showErrorBoxMock,
          },
          shell: { openPath: vi.fn(async () => "") },
          ipcMain: { handle: vi.fn() },
          safeStorage: {
            isEncryptionAvailable: () => false,
            encryptString: () => Buffer.alloc(0),
            decryptString: () => "",
          },
        },
      });

      const started = await coordinator.bootstrap();
      expect(started).toBe(false);
      expect(showErrorBoxMock).toHaveBeenCalledWith(
        "Nango Startup Failed",
        expect.stringContaining("standalone.tar"),
      );
      const secretsFile = path.join(tmpUserData, "secrets.bin");
      expect(fs.existsSync(secretsFile)).toBe(true);
      const envelope = JSON.parse(fs.readFileSync(secretsFile, "utf8")) as {
        encrypted: boolean;
      };
      expect(envelope.encrypted).toBe(false);
      expect(quitMock).toHaveBeenCalledTimes(1);
    } finally {
      if (originalPlatform) {
        Object.defineProperty(process, "platform", originalPlatform);
      }
      fs.rmSync(tmpUserData, { recursive: true, force: true });
    }
  });

  it("attaches directly to devServerUrl in desktop:dev mode without embedded PG or standalone.tar", async () => {
    const quitMock = vi.fn();
    const lockMock = vi.fn(() => true);
    const loadURLMock = vi.fn(async () => {});
    const showMock = vi.fn();
    const focusMock = vi.fn();
    const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
    const closedListeners: Array<() => void> = [];

    class FakeBrowserWindow {
      webContents = {
        reload: vi.fn(),
        reloadIgnoringCache: vi.fn(),
        toggleDevTools: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        on: vi.fn(),
      };
      loadURL = loadURLMock;
      show = showMock;
      hide = vi.fn();
      focus = focusMock;
      isMinimized = () => false;
      restore = vi.fn();
      isDestroyed = () => false;
      removeMenu = vi.fn();
      on = (event: string, listener: () => void) => {
        if (event === "closed") closedListeners.push(listener);
      };
    }

    const coordinator = new DesktopAppCoordinator({
      resourcesPath: "/nonexistent-resources",
      devServerUrl: "http://localhost:9300",
      electron: {
        app: {
          requestSingleInstanceLock: lockMock,
          quit: quitMock,
          getVersion: () => "0.39.1",
          getPath: () => os.tmpdir(),
          whenReady: async () => {},
          on: vi.fn(),
        },
        BrowserWindow: FakeBrowserWindow as unknown as never,
        Tray: vi.fn() as unknown as never,
        Menu: { buildFromTemplate: vi.fn() },
        dialog: {
          showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: ["D:\\skills\\demo"] })),
          showErrorBox: vi.fn(),
        },
        shell: { openPath: vi.fn(async () => "") },
        ipcMain: {
          handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
            ipcHandlers.set(channel, listener);
          },
        },
        safeStorage: {
          isEncryptionAvailable: () => false,
          encryptString: () => Buffer.alloc(0),
          decryptString: () => "",
        },
      },
    });

    const started = await coordinator.bootstrap();
    expect(started).toBe(true);
    expect(lockMock).not.toHaveBeenCalled();
    expect(loadURLMock).toHaveBeenCalledWith("http://localhost:9300");
    expect(showMock).toHaveBeenCalledTimes(1);
    expect(focusMock).toHaveBeenCalledTimes(1);
    expect(ipcHandlers.has(IPC_CHANNELS.SELECT_FOLDER)).toBe(true);
    expect(ipcHandlers.has(IPC_CHANNELS.GET_APP_VERSION)).toBe(true);

    // Closing the dev window exits immediately instead of hiding to tray.
    expect(closedListeners).toHaveLength(1);
    closedListeners[0]!();
    expect(quitMock).toHaveBeenCalledTimes(1);
  });

  it("sets use-mock-keychain before whenReady() on darwin and flushes cookies on shutdown", async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", {
      value: "darwin",
      configurable: true,
    });
    try {
      const callOrder: string[] = [];
      const appendSwitchMock = vi.fn((flag: string) => {
        callOrder.push(`switch:${flag}`);
      });
      const flushStoreMock = vi.fn(async () => {
        callOrder.push("flushStore");
      });

      class FakeBrowserWindow {
        webContents = {
          reload: vi.fn(),
          reloadIgnoringCache: vi.fn(),
          toggleDevTools: vi.fn(),
          setWindowOpenHandler: vi.fn(),
          on: vi.fn(),
          session: { cookies: { flushStore: flushStoreMock } },
        };
        loadURL = vi.fn(async () => {});
        show = vi.fn();
        hide = vi.fn();
        focus = vi.fn();
        isMinimized = () => false;
        restore = vi.fn();
        isDestroyed = () => false;
        removeMenu = vi.fn();
        on = vi.fn();
      }

      const coordinator = new DesktopAppCoordinator({
        resourcesPath: "/nonexistent-resources",
        devServerUrl: "http://localhost:9300",
        electron: {
          app: {
            commandLine: { appendSwitch: appendSwitchMock },
            requestSingleInstanceLock: () => true,
            quit: vi.fn(),
            getVersion: () => "0.39.1",
            getPath: () => os.tmpdir(),
            whenReady: async () => {
              callOrder.push("whenReady");
            },
            on: vi.fn(),
          },
          BrowserWindow: FakeBrowserWindow as unknown as never,
          Tray: vi.fn() as unknown as never,
          Menu: { buildFromTemplate: vi.fn() },
          dialog: { showOpenDialog: vi.fn(), showErrorBox: vi.fn() },
          shell: { openPath: vi.fn(async () => "") },
          ipcMain: { handle: vi.fn() },
          safeStorage: {
            isEncryptionAvailable: () => false,
            encryptString: () => Buffer.alloc(0),
            decryptString: () => "",
          },
        },
      });

      await coordinator.bootstrap();
      expect(appendSwitchMock).toHaveBeenCalledWith("use-mock-keychain");
      expect(callOrder.indexOf("switch:use-mock-keychain")).toBeLessThan(
        callOrder.indexOf("whenReady"),
      );

      await coordinator.shutdownServicesOnly();
      expect(flushStoreMock).toHaveBeenCalledTimes(1);
    } finally {
      if (originalPlatform) {
        Object.defineProperty(process, "platform", originalPlatform);
      }
    }
  });

  it("does not append use-mock-keychain on win32", async () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });
    try {
      const appendSwitchMock = vi.fn();
      const coordinator = new DesktopAppCoordinator({
        resourcesPath: "/resources",
        electron: {
          app: {
            commandLine: { appendSwitch: appendSwitchMock },
            requestSingleInstanceLock: () => false,
            quit: vi.fn(),
            getVersion: () => "1.0.0",
            getPath: () => os.tmpdir(),
            whenReady: async () => {},
            on: vi.fn(),
          },
          BrowserWindow: vi.fn() as unknown as never,
          Tray: vi.fn() as unknown as never,
          Menu: { buildFromTemplate: vi.fn() },
          dialog: { showOpenDialog: vi.fn(), showErrorBox: vi.fn() },
          shell: { openPath: vi.fn(async () => "") },
          ipcMain: { handle: vi.fn() },
          safeStorage: {
            isEncryptionAvailable: () => false,
            encryptString: () => Buffer.alloc(0),
            decryptString: () => "",
          },
        },
      });

      await coordinator.bootstrap();
      expect(appendSwitchMock).not.toHaveBeenCalled();
    } finally {
      if (originalPlatform) {
        Object.defineProperty(process, "platform", originalPlatform);
      }
    }
  });
});
