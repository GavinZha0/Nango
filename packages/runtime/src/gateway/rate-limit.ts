// In-memory exponential-backoff rate limiter for password-authenticated endpoints.

export interface AuthRateLimiterOptions {
  windowMs?: number;
  maxAttempts?: number;
  baseLockMs?: number;
  maxLockMs?: number;
  now?: () => number;
}

interface BucketEntry {
  failures: number;
  lastFailureAt: number;
  lockCount: number;
  lockedUntil: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSec: number;
}

const DEFAULT_WINDOW_MS = 15 * 60_000;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_LOCK_MS = 60_000;
const DEFAULT_MAX_LOCK_MS = 15 * 60_000;
const MAX_ENTRIES = 10_000;

export class AuthRateLimiter {
  private readonly windowMs: number;
  private readonly maxAttempts: number;
  private readonly baseLockMs: number;
  private readonly maxLockMs: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, BucketEntry>();

  constructor(opts: AuthRateLimiterOptions = {}) {
    this.windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.baseLockMs = opts.baseLockMs ?? DEFAULT_BASE_LOCK_MS;
    this.maxLockMs = opts.maxLockMs ?? DEFAULT_MAX_LOCK_MS;
    this.now = opts.now ?? Date.now;
  }

  check(keys: readonly string[]): RateLimitCheckResult {
    const t = this.now();
    let maxRemainingMs = 0;
    for (const key of keys) {
      const entry = this.buckets.get(key);
      if (!entry) continue;
      if (this.isExpired(entry, t)) {
        this.buckets.delete(key);
        continue;
      }
      if (entry.lockedUntil > t) {
        maxRemainingMs = Math.max(maxRemainingMs, entry.lockedUntil - t);
      }
    }
    if (maxRemainingMs > 0) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(maxRemainingMs / 1000)) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordFailure(keys: readonly string[]): void {
    const t = this.now();
    if (this.buckets.size >= MAX_ENTRIES) {
      this.prune(t);
    }
    for (const key of keys) {
      const existing = this.buckets.get(key);
      const entry: BucketEntry =
        existing && !this.isExpired(existing, t)
          ? existing
          : { failures: 0, lastFailureAt: t, lockCount: 0, lockedUntil: 0 };

      entry.failures += 1;
      entry.lastFailureAt = t;
      if (entry.failures >= this.maxAttempts) {
        const lockMs = Math.min(this.maxLockMs, this.baseLockMs * 2 ** entry.lockCount);
        entry.lockCount += 1;
        entry.lockedUntil = t + lockMs;
      }
      this.buckets.set(key, entry);
    }
  }

  reset(keys: readonly string[]): void {
    for (const key of keys) {
      this.buckets.delete(key);
    }
  }

  private isExpired(entry: BucketEntry, t: number): boolean {
    return t >= entry.lockedUntil && t - entry.lastFailureAt > this.windowMs;
  }

  private prune(t: number): void {
    for (const [key, entry] of this.buckets) {
      if (this.isExpired(entry, t)) this.buckets.delete(key);
    }
  }
}
