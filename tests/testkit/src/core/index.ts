import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

export interface TempRoot {
  readonly rootDir: string;
  readonly dataDir: string;
  readonly spaceDir: string;
  cleanup(): void;
}

export function removeDirWithRetry(dir: string): void {
  try {
    // QUIRK: Windows holds SQLite WAL / fs.watch handles briefly after close; retry avoids EBUSY.
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Best-effort cleanup; OS temp reaper clears leftover locked handles.
  }
}

export function tempRoot(prefix = "nango-test"): TempRoot {
  const rootDir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const dataDir = join(rootDir, "data");
  const spaceDir = join(rootDir, "space");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(spaceDir, { recursive: true });

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    removeDirWithRetry(rootDir);
  };

  try {
    onTestFinished(cleanup);
  } catch {
    // Outside a Vitest test context (e.g. beforeAll or standalone script); caller invokes cleanup().
  }

  return { rootDir, dataDir, spaceDir, cleanup };
}

export function uniqueId(prefix = "id"): string {
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

export async function waitFor<T>(
  check: () => T | Promise<T>,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<NonNullable<T>> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const intervalMs = opts.intervalMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() <= deadline) {
    try {
      const value = await check();
      if (value !== undefined && value !== null && value !== false) {
        return value as NonNullable<T>;
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }

  const suffix = lastError instanceof Error ? `: ${lastError.message}` : "";
  throw new Error(`waitFor(${opts.label ?? "condition"}) timed out after ${timeoutMs}ms${suffix}`);
}
