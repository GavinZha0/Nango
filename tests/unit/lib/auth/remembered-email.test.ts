import { afterEach, describe, expect, it } from "vitest";
import {
  REMEMBERED_EMAIL_COOKIE,
  REMEMBERED_EMAIL_MAX_AGE_S,
  clearRememberedEmail,
  persistRememberedEmail,
  sanitizeRememberedEmail,
} from "@/lib/auth/remembered-email";

describe("remembered-email cookie helpers", () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;

  afterEach(() => {
    Object.defineProperty(globalThis, "document", {
      value: originalDocument,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  });

  it("sanitizes valid emails and decodes URL-encoded cookie values", () => {
    expect(sanitizeRememberedEmail("alice@example.com")).toBe("alice@example.com");
    expect(sanitizeRememberedEmail("  alice%2Bdev%40example.com  ")).toBe(
      "alice+dev@example.com",
    );
  });

  it("rejects empty, malformed, or header-injecting values", () => {
    expect(sanitizeRememberedEmail(undefined)).toBe("");
    expect(sanitizeRememberedEmail("")).toBe("");
    expect(sanitizeRememberedEmail("not-an-email")).toBe("");
    expect(sanitizeRememberedEmail("a@b.com; Path=/evil")).toBe("");
    expect(sanitizeRememberedEmail("a@b.com\r\nSet-Cookie: x=1")).toBe("");
    expect(sanitizeRememberedEmail("%E0%A4%A")).toBe("");
    expect(sanitizeRememberedEmail(`${"a".repeat(250)}@example.com`)).toBe("");
  });

  it("persists and clears the host-scoped cookie via document.cookie", () => {
    let cookieJar = "";
    Object.defineProperty(globalThis, "document", {
      value: {
        get cookie() {
          return cookieJar;
        },
        set cookie(val: string) {
          cookieJar = val;
        },
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: { location: { protocol: "http:" } },
      configurable: true,
      writable: true,
    });

    persistRememberedEmail("alice+dev@example.com");
    expect(cookieJar).toBe(
      `${REMEMBERED_EMAIL_COOKIE}=alice%2Bdev%40example.com; Path=/; Max-Age=${REMEMBERED_EMAIL_MAX_AGE_S}; SameSite=Lax`,
    );

    clearRememberedEmail();
    expect(cookieJar).toBe(
      `${REMEMBERED_EMAIL_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`,
    );
  });

  it("adds Secure attribute over HTTPS", () => {
    let cookieJar = "";
    Object.defineProperty(globalThis, "document", {
      value: {
        get cookie() {
          return cookieJar;
        },
        set cookie(val: string) {
          cookieJar = val;
        },
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: { location: { protocol: "https:" } },
      configurable: true,
      writable: true,
    });

    persistRememberedEmail("alice@example.com");
    expect(cookieJar).toContain("; Secure");
  });
});
