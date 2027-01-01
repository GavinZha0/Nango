import { describe, expect, it } from "vitest";
import { AuthRateLimiter } from "../../src/gateway/rate-limit.js";

describe("AuthRateLimiter", () => {
  it("locks after 5 failures with exponential backoff (1m, 2m, 4m, 8m, 15m cap) and isolates keys", () => {
    let clock = 1_000_000;
    const limiter = new AuthRateLimiter({ now: () => clock });
    const aliceKeys = ["login:acct:alice@x:10.0.0.1", "login:ip:10.0.0.1"];
    const bobKeys = ["login:acct:bob@x:10.0.0.2", "login:ip:10.0.0.2"];

    for (let i = 0; i < 4; i++) {
      expect(limiter.check(aliceKeys).allowed).toBe(true);
      limiter.recordFailure(aliceKeys);
    }
    expect(limiter.check(aliceKeys).allowed).toBe(true);

    // 5th failure triggers 1-minute lockout.
    limiter.recordFailure(aliceKeys);
    const firstLock = limiter.check(aliceKeys);
    expect(firstLock.allowed).toBe(false);
    expect(firstLock.retryAfterSec).toBe(60);

    // Another IP is unaffected.
    expect(limiter.check(bobKeys).allowed).toBe(true);

    // After 1 minute, attempts are allowed again; another failure doubles lockout to 2m, then 4m, 8m, 15m cap.
    const expectedLocksSec = [120, 240, 480, 900, 900];
    clock += 60_000;
    for (const sec of expectedLocksSec) {
      expect(limiter.check(aliceKeys).allowed).toBe(true);
      limiter.recordFailure(aliceKeys);
      const locked = limiter.check(aliceKeys);
      expect(locked.allowed).toBe(false);
      expect(locked.retryAfterSec).toBe(sec);
      clock += sec * 1000;
    }

    // Reset clears account bucket immediately.
    limiter.recordFailure(["login:acct:alice@x:10.0.0.1"]);
    expect(limiter.check(["login:acct:alice@x:10.0.0.1"]).allowed).toBe(false);
    limiter.reset(["login:acct:alice@x:10.0.0.1"]);
    expect(limiter.check(["login:acct:alice@x:10.0.0.1"]).allowed).toBe(true);
  });

  it("expires failure window after 15 minutes of inactivity", () => {
    let clock = 1_000_000;
    const limiter = new AuthRateLimiter({ now: () => clock });
    const keys = ["login:acct:a@x:1.1.1.1"];

    for (let i = 0; i < 4; i++) limiter.recordFailure(keys);
    clock += 15 * 60_000 + 1;
    // Window expired: next failure starts fresh at 1 (not 5).
    limiter.recordFailure(keys);
    expect(limiter.check(keys).allowed).toBe(true);
  });
});
