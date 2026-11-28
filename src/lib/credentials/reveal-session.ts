import "server-only";

/** Duration an admin reveal window stays open after password verification. */
export const REVEAL_WINDOW_MS = 3 * 60 * 1000;

const FAILURE_WINDOW_MS = 60 * 1000;
const MAX_FAILURES_PER_WINDOW = 5;

export const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
} as const;

interface RevealWindowEntry {
  userId: string;
  expiresAt: number;
}

interface RevealStateHolder {
  windows: Map<string, RevealWindowEntry>;
  failures: Map<string, number[]>;
}

declare global {
  var __nangoCredentialRevealState: RevealStateHolder | undefined;
}

const state: RevealStateHolder = (globalThis.__nangoCredentialRevealState ??= {
  windows: new Map<string, RevealWindowEntry>(),
  failures: new Map<string, number[]>(),
});

export function isCredentialRevealDisabled(): boolean {
  const raw = process.env.NANGO_DISABLE_ADMIN_CREDENTIAL_REVEAL?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function isUnlockRateLimited(userId: string, now: number = Date.now()): boolean {
  const recent = (state.failures.get(userId) ?? []).filter((ts) => now - ts < FAILURE_WINDOW_MS);
  if (recent.length === 0) {
    state.failures.delete(userId);
    return false;
  }
  state.failures.set(userId, recent);
  return recent.length >= MAX_FAILURES_PER_WINDOW;
}

export function recordUnlockFailure(userId: string, now: number = Date.now()): void {
  const recent = (state.failures.get(userId) ?? []).filter((ts) => now - ts < FAILURE_WINDOW_MS);
  recent.push(now);
  state.failures.set(userId, recent);
}

export function grantRevealWindow(
  sessionId: string,
  userId: string,
  now: number = Date.now(),
): number {
  const expiresAt = now + REVEAL_WINDOW_MS;
  state.windows.set(sessionId, { userId, expiresAt });
  state.failures.delete(userId);
  return expiresAt;
}

export function revokeRevealWindow(sessionId: string): void {
  state.windows.delete(sessionId);
}

export function getRevealWindowExpiry(
  sessionId: string,
  userId: string,
  now: number = Date.now(),
): number | null {
  const entry = state.windows.get(sessionId);
  if (!entry) return null;
  if (entry.userId !== userId || entry.expiresAt <= now) {
    state.windows.delete(sessionId);
    return null;
  }
  return entry.expiresAt;
}

/** Test helper. */
export function resetRevealSessionsForTest(): void {
  state.windows.clear();
  state.failures.clear();
}
