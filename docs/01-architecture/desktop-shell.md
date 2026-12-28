# Desktop Shell Architecture (Thin Electron Wrapper)

> **Scope**: Responsibilities, process lifecycle, tray-resident memory optimization, OS Keychain (`safeStorage`) master-key bridge, native OS dialogs/notifications, packaging, and strict shell-to-daemon decoupling (`apps/desktop/`, target < 500 LOC).  
> **Related Specs**: [Architecture Overview](./overview.md) · [Protocol & Gateway](./protocol-and-gateway.md) · [Credentials & Auth](./credentials-and-auth.md)  
> **Status**: **Planned (P1.4).** `apps/desktop/` does not exist yet; today the daemon runs standalone (`packages/runtime/src/dev-server.ts`) and the UI is served by Vite. Everything below is the target design.

---

## 1. Positioning: Strictly a Thin Native Host

`apps/desktop/` contains **zero business logic** and never imports `packages/kernel` or `packages/domains/*`. All AI orchestration, persistence, and tool execution run inside the independent **Node 26 Runtime Daemon** (`127.0.0.1:9310`).

Because the boundary is purely **process lifecycle + HTTP/WebSocket + narrow IPC**, Nango runs equally well in:
1. **Desktop Mode (Default — macOS, Windows, Linux)**: Electron shell spawns and supervises the Node 26 daemon, hosts the Vite UI bundle, and bridges native OS capabilities.
2. **Headless Daemon + Browser Mode (Linux / Dev Server / WSL)** — the only mode available today: Running the Node 26 daemon standalone (currently `packages/runtime/src/dev-server.ts`; packaged `nango-daemon` planned) and accessing the UI from any modern browser—ideal for always-on personal servers or small-team Linux hosts.
3. **Remote Server Switcher (Local ↔ Team Server, planned P2.5)**: The desktop UI will include a lightweight **Server Switcher** (default `http://127.0.0.1:9310`) that can point to a shared Linux Team Server (`https://nango.team.internal`), letting one desktop client seamlessly switch between a personal local workbench and a shared team instance.
4. **Future Shell Swap**: Keeping `apps/desktop/` < 500 LOC preserves the option to swap Electron for Tauri v2 later with zero changes to `packages/*`.

```mermaid
flowchart TD
    subgraph Electron["apps/desktop (Thin Electron Shell < 500 LOC)"]
        Main["Main Process<br/>Sidecar Supervisor · Tray · AutoUpdate · safeStorage · Dialogs"]
        Win["BrowserWindow (Vite React 19 UI)<br/>Destroyed on Close to Reclaim RAM"]
        Preload["Minimal preload.ts<br/>(Native Dir Picker · Open External URL)"]
    end

    subgraph Daemon["Node 26 Runtime Sidecar (127.0.0.1:9310)"]
        GW["RuntimeGateway (Hono HTTP + WS)"]
        Kernel["NangoKernel (SQLite WAL · Triggers · Outbox)"]
        Vault["CredentialVault (AES-256-GCM)"]
    end

    Main -->|"Spawn · Healthcheck · Graceful SIGTERM"| Daemon
    Main -->|"OS Keychain Master Key (safeStorage)"| Vault
    Kernel -->|"DesktopDeliveryChannel (Notification IPC/WS)"| Main
    Win <-->|"HTTP + WebSocket (LocalAuthManager)"| GW
```

---

## 2. Five Core Shell Responsibilities

### 2.1 Node 26 Runtime Sidecar Lifecycle
- **Launch**: On app ready, spawns the bundled portable **Node 26 LTS** running the runtime daemon on `127.0.0.1:9310` with the default `~/Nango/` root (`--home-dir` / `--space-dir` / `--data-dir` overridable) and a per-boot random `daemonToken` passed via stdin/pipe (never CLI args or env vars visible in `ps`).
- **Readiness & Crash Supervision**: Polls `GET /api/health` until ready before showing `BrowserWindow`. If the daemon exits unexpectedly, restarts it with bounded backoff and notifies the UI to reconnect.
- **Graceful Shutdown**: On explicit **Quit** (from tray or menu) or OS shutdown, sends graceful stop signal and waits (up to 5s) for `kernel.shutdown()` to checkpoint active runs cleanly before exiting.

### 2.2 Tray Residency & Window-Close RAM Reclamation
- **Close-to-Tray**: Closing the main window **does not quit the daemon**—background long-running tasks, schedules, and Heartbeat keep running uninterrupted.
- **Reclaim Chromium Renderer Memory**: Closing the window destroys the `BrowserWindow` renderer process (keeping only the tiny tray icon + Node daemon at ~50–80 MB RSS); clicking the tray icon recreates the window cleanly and rehydrates from SQLite + WebSocket.
- **Tray Menu**: Open Workbench, active/pending-approval task badge count, Pause/Resume Schedules, and Quit Nango.

### 2.3 OS Keychain Master-Key Bridge (`OsKeychainMasterKeyProvider`)
- Replaces the current `FileMasterKeyProvider` plaintext key file (`~/Nango/data/.master.key`) with Electron's **`safeStorage`** (macOS Keychain / Windows DPAPI):
  - On first launch, generates a 32-byte random master key, encrypts it via `safeStorage.encryptString()`, and saves the OS-encrypted blob to `~/Nango/data/.master.key.enc` (`0600`).
  - On subsequent launches, decrypts the master key in memory and passes it securely to the daemon over an anonymous pipe at startup so `CredentialVault` never stores plaintext master keys on disk.

### 2.4 Native OS Capabilities
- **Desktop Notifications**: Subscribes to `DesktopDeliveryChannel` events filtered by authenticated `userId` and shows native OS notifications (`new Notification({ title, body })`); clicking a notification restores/focuses `BrowserWindow` and navigates straight to the target Task or pending `interaction`.
- **Native Directory Picker**: Minimal `preload.ts` bridge exposing `selectDirectory()` (`dialog.showOpenDialog({ properties: ['openDirectory'] })`) for adding `host.authorized_paths` or selecting a task `workingDir` (automatically hidden in UI when the Server Switcher points to a remote Team Server).
- **System Browser Launch**: Opens OAuth 2.1 PKCE authorization URLs and external links in the user's default OS browser (`shell.openExternal`)—never inside an embedded Electron webview.

### 2.5 Packaging & Auto-Update (macOS, Windows & Linux)
- Built with `electron-builder`:
  - **Windows**: NSIS installer (`x64`) — primary CI/release target
  - **macOS**: DMG (`arm64` / `x64`) — primary CI/release target
  - **Linux**: AppImage / `.deb` (`x64` / `arm64`, on demand; `safeStorage` uses `libsecret`/GNOME Keyring/KWallet with `0600` file fallback on minimal setups)
- **Bundled Binaries (Leaner Than V1)**: Bundles only portable **Node 26 LTS**, pre-built `packages/ui/dist` static assets, and offline **DuckDB 2.0** extensions. Completely eliminates V1's ~300 MB Portable PostgreSQL 18 cluster and Next.js `.pnpm` standalone junction machinery.
- **Auto-Update**: Standard `electron-updater` checking GitHub Releases, applying updates cleanly after graceful daemon shutdown.

---

## 3. Implementation & Verification Checklist (P1.4)

1. Scaffold `apps/desktop/` (`main.ts`, `sidecar.ts`, `keychain.ts`, `tray.ts`, `preload.ts`, `electron-builder.yml`).
2. Wire `OsKeychainMasterKeyProvider` stdin-pipe bootstrap into `packages/runtime/src/dev-server.ts` / daemon entry.
3. Wire `DesktopDeliveryChannel` from `NangoKernel.outbox` to Electron `Notification` with click-to-navigate deep linking.
4. Add `pnpm desktop:dev` (Electron window pointing to Vite dev server + live daemon) and `pnpm desktop:dist` packaging scripts.

### Verification Gate
- **Lifecycle & Graceful Checkpoint test**: Close window → verify renderer destroyed while daemon keeps running a background task → Quit from tray → verify `kernel.shutdown()` cleanly requeues active runs and exits with code 0.
- **Keychain test**: First launch creates `.master.key.enc` via `safeStorage` (no plaintext `.master.key`); restart decrypts stored `CredentialVault` entries cleanly.
- **Notification Deep-Link test**: Pending HITL approval triggers OS notification; clicking it restores the window and opens the approval card.
