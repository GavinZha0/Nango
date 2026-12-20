import { randomBytes } from "node:crypto";

// Monotonic time-ordered id (ms hex + 6 random bytes).
export function createId(prefix?: string): string {
  const ts = Date.now().toString(16).padStart(11, "0");
  const rand = randomBytes(6).toString("hex");
  return prefix ? `${prefix}_${ts}${rand}` : `${ts}${rand}`;
}
