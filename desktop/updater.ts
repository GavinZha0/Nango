/**
 * Auto-update controller for Nango Desktop.
 *
 * Wraps `electron-updater` (via a typed adapter interface) with `autoDownload`
 * disabled so startup checks only inspect release metadata. On Windows, users
 * explicitly trigger download & install from the system tray (running the
 * ordered graceful shutdown `ServerManager.stop()` -> `PostgresManager.stop()`
 * before `quitAndInstall()`). On macOS, users are directed to the GitHub
 * Releases page to download the signed/unsigned DMG manually.
 *
 * See docs/desktop-architecture.md.
 */

export const GITHUB_RELEASES_BASE_URL =
  "https://github.com/GavinZha0/Nango/releases";

export function buildGitHubReleaseUrl(version?: string): string {
  const trimmed = version?.trim();
  if (!trimmed || trimmed === "unknown") {
    return `${GITHUB_RELEASES_BASE_URL}/latest`;
  }
  const normalized = trimmed.replace(/^v/i, "");
  return `${GITHUB_RELEASES_BASE_URL}/tag/v${encodeURIComponent(normalized)}`;
}

export interface AutoUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  on(
    event:
      | "update-available"
      | "update-not-available"
      | "download-progress"
      | "update-downloaded"
      | "error",
    listener: (...args: unknown[]) => void,
  ): void;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export type UpdateState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "up-to-date" }
  | { status: "available"; version: string }
  | { status: "downloading"; version: string; percent?: number }
  | { status: "downloaded"; version: string }
  | { status: "error"; message: string };

export interface DesktopUpdateControllerOptions {
  updater: AutoUpdaterLike;
  /**
   * Graceful shutdown callback that stops `server.js` and `postgres` before
   * the installer replaces binaries on disk.
   */
  prepareForInstall: () => Promise<void>;
  onStateChange?: (state: UpdateState) => void;
}

function extractVersion(info: unknown): string {
  if (info && typeof info === "object" && "version" in info) {
    const v = (info as { version?: unknown }).version;
    if (typeof v === "string" && v.trim().length > 0) {
      return v.trim();
    }
  }
  return "unknown";
}

function extractProgressPercent(info: unknown): number | undefined {
  if (info && typeof info === "object" && "percent" in info) {
    const raw = (info as { percent?: unknown }).percent;
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return Math.max(0, Math.min(100, Math.round(raw)));
    }
  }
  return undefined;
}

export class DesktopUpdateController {
  private readonly updater: AutoUpdaterLike;
  private readonly prepareForInstall: () => Promise<void>;
  private readonly onStateChange?: (state: UpdateState) => void;
  private state: UpdateState = { status: "idle" };
  private lastReportedProgressBucket = -1;

  constructor(opts: DesktopUpdateControllerOptions) {
    this.updater = opts.updater;
    this.prepareForInstall = opts.prepareForInstall;
    this.onStateChange = opts.onStateChange;

    // Never silently download large installers on boot or install on quit
    // before PostgreSQL 18 and Next.js standalone are cleanly stopped.
    this.updater.autoDownload = false;
    this.updater.autoInstallOnAppQuit = false;

    this.updater.on("update-available", (info: unknown) => {
      this.setState({ status: "available", version: extractVersion(info) });
    });

    this.updater.on("update-not-available", () => {
      this.setState({ status: "up-to-date" });
    });

    this.updater.on("download-progress", (info: unknown) => {
      if (this.state.status !== "downloading") return;
      const percent = extractProgressPercent(info);
      if (percent === undefined) return;
      const bucket = Math.floor(percent / 10);
      if (bucket === this.lastReportedProgressBucket) return;
      this.lastReportedProgressBucket = bucket;
      this.setState({
        status: "downloading",
        version: this.state.version,
        percent,
      });
    });

    this.updater.on("update-downloaded", (info: unknown) => {
      const version = extractVersion(info);
      const fallbackVersion =
        this.state.status === "downloading" || this.state.status === "available"
          ? this.state.version
          : version;
      this.lastReportedProgressBucket = -1;
      this.setState({
        status: "downloaded",
        version: version === "unknown" ? fallbackVersion : version,
      });
    });

    this.updater.on("error", (err: unknown) => {
      this.lastReportedProgressBucket = -1;
      const msg = err instanceof Error ? err.message : String(err);
      this.setState({ status: "error", message: msg });
    });
  }

  getState(): UpdateState {
    return this.state;
  }

  private setState(next: UpdateState): void {
    this.state = next;
    this.onStateChange?.(next);
  }

  /**
   * Perform a non-throwing background metadata check for updates.
   */
  async checkForUpdatesSafely(): Promise<UpdateState> {
    if (
      this.state.status === "checking" ||
      this.state.status === "downloading"
    ) {
      return this.state;
    }
    this.setState({ status: "checking" });
    try {
      await this.updater.checkForUpdates();
      if (this.getState().status === "checking") {
        this.setState({ status: "up-to-date" });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setState({ status: "error", message: msg });
    }
    return this.state;
  }

  /**
   * Explicitly download an available update (used on Windows after user click).
   */
  async downloadUpdateSafely(): Promise<UpdateState> {
    if (this.state.status !== "available") {
      return this.state;
    }
    const targetVersion = this.state.version;
    this.lastReportedProgressBucket = -1;
    this.setState({ status: "downloading", version: targetVersion, percent: 0 });
    try {
      await this.updater.downloadUpdate();
    } catch (err) {
      this.lastReportedProgressBucket = -1;
      const msg = err instanceof Error ? err.message : String(err);
      this.setState({ status: "error", message: msg });
    }
    return this.state;
  }

  /**
   * Stop `server.js` and `postgres` cleanly before triggering `quitAndInstall`
   * so Windows NSIS never collides with locked database files.
   */
  async installDownloadedUpdate(): Promise<void> {
    if (this.state.status !== "downloaded") {
      throw new Error(
        `Cannot install update when state is "${this.state.status}" (expected "downloaded").`,
      );
    }

    await this.prepareForInstall();
    this.updater.quitAndInstall(false, true);
  }
}
