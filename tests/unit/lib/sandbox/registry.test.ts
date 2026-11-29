import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { configOverrides } = vi.hoisted(() => ({
  configOverrides: new Map<string, string>(),
}));

vi.mock("@/lib/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config")>();
  return {
    ...actual,
    getConfig: (key: string, defaultValue: string) =>
      configOverrides.get(key) ?? defaultValue,
    getConfigNumber: (_key: string, defaultValue: number) => defaultValue,
    getConfigMs: (_key: string, defaultSeconds: number) => defaultSeconds * 1000,
    getConfigBoolean: (_key: string, defaultValue: boolean) => defaultValue,
  };
});

import {
  ADAPTERS,
  getActiveAdapter,
  getConfiguredSandboxMode,
  _resetActiveAdapterCache,
} from "@/lib/sandbox/registry.server";
import { SANDBOX_BACKENDS } from "@/lib/sandbox/types";

const origDesktop = process.env.NANGO_DESKTOP;

beforeEach(() => {
  configOverrides.clear();
  delete process.env.NANGO_DESKTOP;
  _resetActiveAdapterCache();
  vi.spyOn(ADAPTERS.service, "isAvailable").mockResolvedValue(true);
  vi.spyOn(ADAPTERS.wasm, "isAvailable").mockResolvedValue(true);
});

afterEach(() => {
  if (origDesktop === undefined) {
    delete process.env.NANGO_DESKTOP;
  } else {
    process.env.NANGO_DESKTOP = origDesktop;
  }
  _resetActiveAdapterCache();
});

describe("sandbox registry — adapter table", () => {
  it("declares service and wasm backends", () => {
    expect(Object.keys(ADAPTERS)).toEqual(["service", "wasm"]);
  });

  it("SANDBOX_BACKENDS contains 'service' and 'wasm'", () => {
    expect([...SANDBOX_BACKENDS]).toEqual(["service", "wasm"]);
  });

  it("both backends are initialized", () => {
    expect(ADAPTERS.service?.backend).toBe("service");
    expect(ADAPTERS.wasm?.backend).toBe("wasm");
  });
});

describe("sandbox registry — adapter selection", () => {
  it("defaults to service in Docker / non-desktop mode", async () => {
    expect(getConfiguredSandboxMode()).toBe("service");
    const a = await getActiveAdapter();
    expect(a.backend).toBe("service");
  });

  it("defaults to wasm when NANGO_DESKTOP=1", async () => {
    process.env.NANGO_DESKTOP = "1";
    expect(getConfiguredSandboxMode()).toBe("wasm");
    const a = await getActiveAdapter();
    expect(a.backend).toBe("wasm");
  });

  it("honors explicit sandbox.mode override without restart", async () => {
    configOverrides.set("sandbox.mode", "wasm");
    expect((await getActiveAdapter()).backend).toBe("wasm");

    configOverrides.set("sandbox.mode", "service");
    expect((await getActiveAdapter()).backend).toBe("service");
  });

  it("throws when selected service backend is unavailable", async () => {
    vi.spyOn(ADAPTERS.service, "isAvailable").mockResolvedValue(false);
    await expect(getActiveAdapter()).rejects.toThrow("Sandbox service is not reachable");
  });

  it("throws when selected wasm backend is unavailable", async () => {
    configOverrides.set("sandbox.mode", "wasm");
    vi.spyOn(ADAPTERS.wasm, "isAvailable").mockResolvedValue(false);
    await expect(getActiveAdapter()).rejects.toThrow("Pyodide WASM sandbox is not ready");
  });
});
