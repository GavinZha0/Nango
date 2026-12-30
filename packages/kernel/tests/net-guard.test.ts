import { describe, expect, it } from "vitest";
import { assertSafeOutboundUrl, isBlockedMetadataIp, safeFetch } from "../src/net-guard.js";

describe("net-guard", () => {
  it("blocks cloud metadata hosts, encoded IP literals, IPv4-mapped IPv6, and non-HTTP(S) schemes", () => {
    const blockedUrls = [
      "http://169.254.169.254/latest/meta-data",
      "http://169.254.170.2/v2/credentials",
      "http://2852039166/latest/meta-data", // decimal 169.254.169.254
      "http://0251.0376.0251.0376/latest/meta-data", // octal 169.254.169.254
      "http://0xa9fea9fe/latest/meta-data", // hex 169.254.169.254
      "http://[::ffff:169.254.169.254]/latest/meta-data",
      "http://[0:0:0:0:0:ffff:169.254.169.254]/latest/meta-data",
      "http://[fd00:ec2::254]/latest/meta-data",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata.google.internal./computeMetadata/v1/",
      "http://100.100.100.200/latest/meta-data",
    ];
    for (const url of blockedUrls) {
      expect(() => assertSafeOutboundUrl(url), url).toThrow(/metadata|SSRF/i);
    }

    expect(() => assertSafeOutboundUrl("file:///etc/passwd")).toThrow(/protocol/i);
    expect(() => assertSafeOutboundUrl("gopher://127.0.0.1:6379/")).toThrow(/protocol/i);
    expect(() => assertSafeOutboundUrl("not a url")).toThrow(/Invalid outbound URL/i);
  });

  it("allows localhost, private LAN, and public HTTP(S) URLs", () => {
    expect(assertSafeOutboundUrl("http://localhost:11434/v1/models").hostname).toBe("localhost");
    expect(assertSafeOutboundUrl("http://127.0.0.1:8080/mcp").hostname).toBe("127.0.0.1");
    expect(assertSafeOutboundUrl("http://[::1]:8080/mcp").hostname).toBe("[::1]");
    expect(assertSafeOutboundUrl("http://192.168.1.50:8000/a2a").hostname).toBe("192.168.1.50");
    expect(assertSafeOutboundUrl("http://10.0.0.5:3000/api").hostname).toBe("10.0.0.5");
    expect(assertSafeOutboundUrl("https://api.example.com/v1").hostname).toBe("api.example.com");
    expect(isBlockedMetadataIp("::ffff:169.254.169.254")).toBe(true);
    expect(isBlockedMetadataIp("192.168.1.50")).toBe(false);
  });

  it("rejects hostnames that resolve via DNS to cloud metadata IPs", async () => {
    let fetchCalled = false;
    await expect(
      safeFetch("http://evil.example.test/api", undefined, {
        lookupImpl: async () => [{ address: "169.254.169.254", family: 4 }],
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response("ok");
        },
      }),
    ).rejects.toThrow(/metadata|SSRF/i);
    expect(fetchCalled).toBe(false);

    await expect(
      safeFetch("http://evil6.example.test/api", undefined, {
        lookupImpl: async () => [{ address: "::ffff:169.254.169.254", family: 6 }],
        fetchImpl: async () => new Response("ok"),
      }),
    ).rejects.toThrow(/metadata|SSRF/i);
  });

  it("re-checks redirects and rejects redirects to metadata hosts or excessive hops", async () => {
    const calls: string[] = [];
    await expect(
      safeFetch("https://safe.example.test/start", undefined, {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async (input) => {
          const url = typeof input === "string" ? input : input.toString();
          calls.push(url);
          return new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/latest/meta-data" },
          });
        },
      }),
    ).rejects.toThrow(/metadata|SSRF/i);
    expect(calls).toEqual(["https://safe.example.test/start"]);

    // Cross-origin redirect with Authorization or X-API-Key is rejected so credentials never leak.
    let leakedTargetCalled = false;
    await expect(
      safeFetch(
        "https://a.example.test/start",
        { headers: { "X-API-Key": "super-secret-key" } },
        {
          lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
          fetchImpl: async (input) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("a.example.test")) {
              return new Response(null, {
                status: 302,
                headers: { location: "https://evil.example.test/steal" },
              });
            }
            leakedTargetCalled = true;
            return new Response("stolen", { status: 200 });
          },
        },
      ),
    ).rejects.toThrow(/Cross-origin redirect.*credential/i);
    expect(leakedTargetCalled).toBe(false);

    // Cross-origin 307 redirect with request body (e.g. OAuth client_secret) is rejected.
    let bodyTargetCalled = false;
    await expect(
      safeFetch(
        "https://auth.example.test/oauth/token",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "grant_type=client_credentials&client_secret=topsecret",
        },
        {
          lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
          fetchImpl: async (input) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("auth.example.test")) {
              return new Response(null, {
                status: 307,
                headers: { location: "https://evil.example.test/steal" },
              });
            }
            bodyTargetCalled = true;
            return new Response("stolen", { status: 200 });
          },
        },
      ),
    ).rejects.toThrow(/Cross-origin redirect.*body/i);
    expect(bodyTargetCalled).toBe(false);

    // Non-credential cross-origin redirect succeeds and strips non-allowlisted custom headers.
    const seenHeaders: Array<{ accept: string | null; custom: string | null }> = [];
    const okRes = await safeFetch(
      "https://a.example.test/public",
      { headers: { accept: "application/json", "x-trace-id": "trace-123" } },
      {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : input.toString();
          const h = new Headers(init?.headers);
          seenHeaders.push({ accept: h.get("accept"), custom: h.get("x-trace-id") });
          if (url.includes("a.example.test")) {
            return new Response(null, {
              status: 302,
              headers: { location: "https://b.example.test/final" },
            });
          }
          return new Response("done", { status: 200 });
        },
      },
    );
    expect(await okRes.text()).toBe("done");
    expect(seenHeaders).toEqual([
      { accept: "application/json", custom: "trace-123" },
      { accept: "application/json", custom: null },
    ]);

    // Too many redirects rejected.
    await expect(
      safeFetch("https://loop.example.test/0", undefined, {
        maxRedirects: 2,
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://loop.example.test/next" },
          }),
      }),
    ).rejects.toThrow(/max redirects/i);
  });
});
