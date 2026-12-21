import { rmSync } from "node:fs";

export default async function globalTeardown(): Promise<void> {
  const root = process.env.NANGO_E2E_ROOT;
  if (!root) return;
  try {
    // QUIRK: On Windows, Playwright invokes globalTeardown before stopping webServer,
    // so SQLite/fs.watch handles may still lock the temp dir until process exit.
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // Best-effort cleanup; OS temp reaper removes residual dir once webServer exits.
  }
}
