import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { resolveDefaultConfigValue } from "@/lib/config/defaults";
import { resolveCacheRoot } from "@/lib/data-sources/cache-root";
import { resolvePlaywrightOutputDir } from "@/lib/playwright/storage.server";

describe("Desktop runtime path resolution", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.NANGO_DESKTOP;
    delete process.env.NANGO_USER_DATA_DIR;
    delete process.env.NANGO_DEFAULT_HOST_FILE_ROOT;
    delete process.env.PLAYWRIGHT_OUTPUT_DIR;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("honours NANGO_DEFAULT_HOST_FILE_ROOT and NANGO_USER_DATA_DIR in config defaults and resolveCacheRoot", () => {
    expect(resolveDefaultConfigValue("host.file.root")).toBe("/nango_space");

    const customWorkspace = path.resolve("/tmp/nango_space");
    const customUserData = path.resolve("/tmp/NangoUserData");
    const expectedCache = path.join(customUserData, "cache", "datasource");
    process.env.NANGO_DEFAULT_HOST_FILE_ROOT = customWorkspace;
    process.env.NANGO_USER_DATA_DIR = customUserData;

    expect(resolveDefaultConfigValue("host.file.root")).toBe(customWorkspace);
    expect(resolveDefaultConfigValue("datasource.cache_root")).toBe(expectedCache);
    expect(resolveCacheRoot()).toBe(expectedCache);
  });

  it("derives resolvePlaywrightOutputDir from host.file.root (<root>/playwright)", () => {
    const customWorkspace = path.resolve("/tmp/nango_space");
    process.env.NANGO_DEFAULT_HOST_FILE_ROOT = customWorkspace;
    expect(resolvePlaywrightOutputDir()).toBe(
      path.join(customWorkspace, "playwright"),
    );
  });
});
