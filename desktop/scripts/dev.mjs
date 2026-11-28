/**
 * Lightweight Electron dev launcher (`pnpm desktop:dev`).
 *
 * Compiles `desktop/*.ts`, starts `next dev` with `NANGO_DESKTOP=1` and desktop
 * feature flags (unless `--attach` or `NANGO_DESKTOP_DEV_URL` is provided), waits
 * for `/api/health`, and launches Electron pointed at the dev server with the
 * real `preload.js` bridge.
 *
 * Usage:
 *   pnpm desktop:dev                      # spawn next dev + Electron window
 *   pnpm desktop:dev -- --attach          # attach Electron to an existing dev server
 *   PORT=9305 pnpm desktop:dev            # run on an alternate port
 */

import { execFileSync, spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

const args = new Set(process.argv.slice(2));
const port = Number(process.env.PORT || process.env.APP_PORT || 9300);
const explicitUrl = process.env.NANGO_DESKTOP_DEV_URL?.trim();
const attachOnly = args.has("--attach") || Boolean(explicitUrl);
const devUrl = explicitUrl || `http://localhost:${port}`;

function isPortOpen(targetPort) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: targetPort });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function waitForHealth(url, childRef, timeoutMs = 90_000) {
  const healthUrl = new URL("/api/health", url).toString();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childRef.exited) {
      throw new Error(`Next.js dev server exited prematurely (code ${childRef.exitCode ?? "unknown"}).`);
    }
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return;
    } catch {
      // Server still booting.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for Next.js dev server at ${healthUrl}.`);
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (process.platform === "win32" && typeof child.pid === "number") {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
      });
      return;
    } catch {
      // Fall back to direct kill below.
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore already-exited process.
  }
}

function compileDesktopTs() {
  const tscBin = require.resolve("typescript/bin/tsc", { paths: [repoRoot] });
  console.log("[desktop:dev] Compiling desktop TypeScript…");
  execFileSync(process.execPath, [tscBin, "-p", path.join(repoRoot, "desktop", "tsconfig.json")], {
    cwd: repoRoot,
    stdio: "inherit",
  });
}

async function main() {
  compileDesktopTs();

  let nextChild = null;
  const nextState = { exited: false, exitCode: null };

  const cleanup = () => {
    killTree(nextChild);
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });

  const existingNoProxy = process.env.NO_PROXY ?? process.env.no_proxy ?? "";
  const noProxyEntries = existingNoProxy
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const host of ["127.0.0.1", "localhost"]) {
    if (!noProxyEntries.includes(host)) noProxyEntries.push(host);
  }
  const mergedNoProxy = noProxyEntries.join(",");

  if (!attachOnly) {
    if (await isPortOpen(port)) {
      console.error(
        `[desktop:dev] Port ${port} is already in use. Stop your existing 'pnpm dev' process so NANGO_DESKTOP=1 can be injected, or run 'pnpm desktop:dev -- --attach' / set PORT=<other>.`,
      );
      process.exit(1);
    }

    const nextBin = require.resolve("next/dist/bin/next", { paths: [repoRoot] });
    const nextEnv = {
      ...process.env,
      NANGO_DESKTOP: "1",
      NANGO_ALLOW_STDIO_MCP: "true",
      NO_HTTPS: "1",
      NO_PROXY: mergedNoProxy,
      no_proxy: mergedNoProxy,
      NANGO_DEFAULT_HOST_FILE_ROOT:
        process.env.NANGO_DEFAULT_HOST_FILE_ROOT?.trim() ||
        path.join(repoRoot, "nango_space"),
    };

    console.log(`[desktop:dev] Starting Next.js dev server on ${devUrl} (NANGO_DESKTOP=1)…`);
    nextChild = spawn(process.execPath, [nextBin, "dev", "-p", String(port)], {
      cwd: repoRoot,
      env: nextEnv,
      stdio: "inherit",
    });
    nextChild.on("exit", (code) => {
      nextState.exited = true;
      nextState.exitCode = code;
    });

    await waitForHealth(devUrl, nextState);
  } else {
    console.log(`[desktop:dev] Attaching Electron window to ${devUrl}…`);
  }

  const electronBin = require("electron");
  if (typeof electronBin !== "string") {
    throw new Error("Could not resolve electron binary from devDependencies.");
  }

  // QUIRK: Integrated IDE terminals (VS Code / Cursor / etc.) set
  // `ELECTRON_RUN_AS_NODE=1`, which forces the Electron binary to behave like
  // plain Node.js and breaks `require("electron")` in the main process.
  const electronEnv = {
    ...process.env,
    NANGO_DESKTOP: "1",
    NANGO_DESKTOP_DEV_URL: devUrl,
    NO_PROXY: mergedNoProxy,
    no_proxy: mergedNoProxy,
    ELECTRON_ENABLE_LOGGING: "1",
    NANGO_DEFAULT_HOST_FILE_ROOT:
      process.env.NANGO_DEFAULT_HOST_FILE_ROOT?.trim() ||
      path.join(repoRoot, "nango_space"),
  };
  delete electronEnv.ELECTRON_RUN_AS_NODE;

  console.log(`[desktop:dev] Launching Electron (${electronBin})…`);
  // QUIRK: On Windows, electron.exe is a GUI-subsystem binary whose console
  // output is hidden when spawned with `stdio: "inherit"`. Piping stdout/stderr
  // guarantees main-process logs and startup errors surface in PowerShell.
  const electronChild = spawn(electronBin, [repoRoot], {
    cwd: repoRoot,
    env: electronEnv,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: false,
  });
  electronChild.stdout?.pipe(process.stdout);
  electronChild.stderr?.pipe(process.stderr);

  electronChild.on("error", (err) => {
    console.error("[desktop:dev] Failed to launch Electron:", err.message);
    cleanup();
    process.exit(1);
  });

  electronChild.on("exit", (code, signal) => {
    if (code !== 0) {
      console.error(
        `[desktop:dev] Electron exited (code=${code ?? "null"}, signal=${signal ?? "null"}).`,
      );
    }
    cleanup();
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error("[desktop:dev] Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
