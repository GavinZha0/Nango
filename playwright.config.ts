import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

// Share one isolated temp directory across Playwright main + worker processes, cleaned in globalTeardown.
const e2eRoot = (process.env.NANGO_E2E_ROOT ??= mkdtempSync(join(tmpdir(), "nango-e2e-")));
const dataDir = join(e2eRoot, "data");
const spaceDir = join(e2eRoot, "NangoSpace");
const authStatePath = join(e2eRoot, "auth-state.json");

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 30_000,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? [["html", { open: "never" }], ["list"]] : [["list"]],
  globalTeardown: "./tests/e2e/teardown.global.ts",
  use: {
    baseURL: "http://localhost:9329",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    ...devices["Desktop Chrome"],
    viewport: { width: 1440, height: 900 },
  },
  projects: [
    {
      name: "setup",
      testMatch: /auth\.setup\.ts/,
    },
    {
      name: "workbench",
      dependencies: ["setup"],
      testMatch: /workbench\/.*\.spec\.ts/,
      use: { storageState: authStatePath },
    },
    {
      name: "auth",
      dependencies: ["setup"],
      testMatch: /auth\/.*\.spec\.ts/,
      use: { storageState: { cookies: [], origins: [] } },
    },
  ],
  webServer: [
    {
      command: "node --import tsx/esm tests/testkit/src/fake-llm-server/cli.ts --port 9339",
      url: "http://127.0.0.1:9339/health",
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: `node --import tsx/esm packages/runtime/src/dev-server.ts --port 9319 --data-dir "${dataDir}" --space-dir "${spaceDir}"`,
      url: "http://127.0.0.1:9319/api/health",
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: "node ./node_modules/vite/bin/vite.js --port 9329",
      cwd: "packages/ui",
      env: { NANGO_RUNTIME_ORIGIN: "http://127.0.0.1:9319" },
      url: "http://localhost:9329",
      reuseExistingServer: false,
      timeout: 30_000,
    },
  ],
});
