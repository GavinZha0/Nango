import { describe, expect, it } from "vitest";

import {
  detectHostRuntimeEnv,
  findExecutableOnPath,
} from "@/lib/mcp/runtime-env.server";

describe("mcp/runtime-env.server", () => {
  it("returns isDesktop=false and empty runtimes outside Desktop mode", () => {
    const report = detectHostRuntimeEnv({ isDesktop: false });
    expect(report.isDesktop).toBe(false);
    expect(report.runtimes).toEqual([]);
  });

  it("finds executables across POSIX and Windows PATHs without spawning shells", () => {
    const posixFound = findExecutableOnPath(["uvx", "uv"], {
      platform: "darwin",
      env: { PATH: "/usr/bin:/opt/homebrew/bin:/Users/me/.local/bin" },
      isExecutable: (p) => p === "/Users/me/.local/bin/uvx",
    });
    expect(posixFound).toBe("/Users/me/.local/bin/uvx");

    const winFound = findExecutableOnPath(["uvx"], {
      platform: "win32",
      env: {
        Path: "C:\\Windows\\System32;C:\\Users\\me\\.local\\bin",
        PATHEXT: ".EXE;.CMD;.BAT",
      },
      isExecutable: (p) => p === "C:\\Users\\me\\.local\\bin\\uvx.exe",
    });
    expect(winFound).toBe("C:\\Users\\me\\.local\\bin\\uvx.exe");
  });

  it("reports available runtimes and actionable install commands for missing ones", () => {
    const report = detectHostRuntimeEnv({
      isDesktop: true,
      platform: "darwin",
      execPath: "/Applications/Nango.app/Contents/Resources/node/bin/node",
      env: { PATH: "/usr/bin:/opt/homebrew/bin" },
      isExecutable: (p) => p === "/usr/bin/git" || p === "/opt/homebrew/bin/python3",
      detectBrowsers: () => ({ detected: ["chrome"], recommendedBrowser: "chrome" }),
    });

    expect(report.isDesktop).toBe(true);
    const byId = Object.fromEntries(report.runtimes.map((r) => [r.id, r]));

    expect(byId.node.available).toBe(true);
    expect(byId.git.available).toBe(true);
    expect(byId.python.available).toBe(true);
    expect(byId.browser.available).toBe(true);
    expect(byId.browser.label).toBe("Chrome");

    expect(byId.uvx.available).toBe(false);
    expect(byId.uvx.installCommand).toContain("astral.sh/uv/install.sh");
  });

  it("provides Windows PowerShell install command for missing uvx", () => {
    const report = detectHostRuntimeEnv({
      isDesktop: true,
      platform: "win32",
      execPath: "C:\\Program Files\\Nango\\resources\\node\\node.exe",
      env: { PATH: "C:\\Windows\\System32" },
      isExecutable: () => false,
      detectBrowsers: () => ({ detected: [], recommendedBrowser: null }),
    });

    const byId = Object.fromEntries(report.runtimes.map((r) => [r.id, r]));
    expect(byId.node.available).toBe(true);
    expect(byId.uvx.available).toBe(false);
    expect(byId.uvx.installCommand).toContain("astral.sh/uv/install.ps1");
    expect(byId.browser.available).toBe(false);
  });
});
