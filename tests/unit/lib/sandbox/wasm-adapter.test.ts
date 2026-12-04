import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config")>();
  return {
    ...actual,
    getConfig: (_key: string, defaultValue: string) => defaultValue,
    getConfigNumber: (_key: string, defaultValue: number) => defaultValue,
    getConfigMs: (_key: string, defaultSeconds: number) => defaultSeconds * 1000,
    getConfigBoolean: (key: string, defaultValue: boolean) =>
      key === "sandbox.wasm.auto_download" ? false : defaultValue,
  };
});

import {
  DEFAULT_PYODIDE_VERSION,
  extractPythonImports,
  isValidPyodideVersion,
} from "@/lib/sandbox/adapters/wasm/runtime-manifest";
import {
  isCoreRuntimeReady,
  resolveWasmRuntimeDir,
} from "@/lib/sandbox/adapters/wasm/runtime-manager.server";
import { WasmSandboxAdapter } from "@/lib/sandbox/adapters/wasm/adapter.server";
import { SANDBOX_PARAMS_ENV_KEY } from "@/lib/sandbox/types";

describe("WASM sandbox — manifest & import extraction", () => {
  it("validates configurable Pyodide version strings safely", () => {
    expect(isValidPyodideVersion("314.0.8")).toBe(true);
    expect(isValidPyodideVersion("0.27.7")).toBe(true);
    expect(isValidPyodideVersion("0.29.3-rc1")).toBe(true);
    expect(isValidPyodideVersion("../etc")).toBe(false);
    expect(isValidPyodideVersion("")).toBe(false);
  });

  it("extracts top-level imports and ignores comments", () => {
    const code = `
# import fake_commented_pkg
import json, os as operating_system
import numpy as np
from sklearn.linear_model import LinearRegression
from pyarrow.parquet import read_table # trailing comment
import duckdb
`;
    expect(extractPythonImports(code).sort()).toEqual([
      "duckdb",
      "json",
      "numpy",
      "os",
      "pyarrow",
      "sklearn",
    ]);
  });
});

describe("WasmSandboxAdapter — language gate", () => {
  it("resolves Pyodide runtime dir under NANGO_USER_DATA_DIR when set", () => {
    const origUserDataDir = process.env.NANGO_USER_DATA_DIR;
    try {
      const fakeUserData = path.resolve("/tmp/nango-userdata");
      process.env.NANGO_USER_DATA_DIR = fakeUserData;
      expect(resolveWasmRuntimeDir("314.0.8")).toBe(
        path.join(fakeUserData, "runtime", "pyodide", "314.0.8"),
      );
    } finally {
      if (origUserDataDir === undefined) {
        delete process.env.NANGO_USER_DATA_DIR;
      } else {
        process.env.NANGO_USER_DATA_DIR = origUserDataDir;
      }
    }
  });

  it("refuses javascript and bash scripts cleanly", async () => {
    const adapter = new WasmSandboxAdapter();

    const jsOut = await adapter.run({
      language: "javascript",
      command: ["node", "-"],
      stdin: "console.log(1)",
    });
    expect(jsOut.exitCode).toBe(1);
    expect(jsOut.stderr).toMatch(/supports Python only/i);

    const bashOut = await adapter.run({
      command: ["bash", "-"],
      stdin: "echo hi",
    });
    expect(bashOut.exitCode).toBe(1);
    expect(bashOut.stderr).toMatch(/supports Python only/i);
  });
});

const localRuntimeDir = path.resolve(".cache", "pyodide", DEFAULT_PYODIDE_VERSION);
const hasLocalPyodide = isCoreRuntimeReady(localRuntimeDir);

describe.skipIf(!hasLocalPyodide)(
  "WasmSandboxAdapter — live Pyodide isolation & execution",
  () => {
    const origUserDataDir = process.env.NANGO_USER_DATA_DIR;
    const origSecret = process.env.BETTER_AUTH_SECRET;

    beforeEach(() => {
      delete process.env.NANGO_USER_DATA_DIR;
      process.env.BETTER_AUTH_SECRET = "super-secret-host-token-do-not-leak";
    });

    afterEach(() => {
      if (origUserDataDir === undefined) {
        delete process.env.NANGO_USER_DATA_DIR;
      } else {
        process.env.NANGO_USER_DATA_DIR = origUserDataDir;
      }
      if (origSecret === undefined) {
        delete process.env.BETTER_AUTH_SECRET;
      } else {
        process.env.BETTER_AUTH_SECRET = origSecret;
      }
    });

    it("executes Python with params, env, DATA_DIR, and inputFiles in MEMFS", async () => {
      expect(resolveWasmRuntimeDir()).toBe(localRuntimeDir);
      const adapter = new WasmSandboxAdapter();
      const out = await adapter.run({
        language: "python3",
        command: ["python3", "-"],
        env: {
          [SANDBOX_PARAMS_ENV_KEY]: JSON.stringify({ n: 21 }),
          CUSTOM_FLAG: "hello",
        },
        inputFiles: {
          "sample.txt": Buffer.from("from-memfs", "utf-8"),
        },
        stdin: [
          "import json, os",
          "text = open('sample.txt').read()",
          "print(json.dumps({'rows': [{'ans': params['n'] * 2, 'flag': os.environ['CUSTOM_FLAG'], 'text': text, 'dataDir': DATA_DIR}]}))",
        ].join("\n"),
      });

      expect(out.exitCode).toBe(0);
      const parsed = JSON.parse(out.stdout);
      expect(parsed.rows[0]).toEqual({
        ans: 42,
        flag: "hello",
        text: "from-memfs",
        dataDir: "./tmp/data",
      });
    }, 30_000);

    it("blocks host secret env leakage and host filesystem reads", async () => {
      const adapter = new WasmSandboxAdapter();
      const pkgJsonPath = path.resolve("package.json").replace(/\\/g, "/");
      expect(fs.existsSync(pkgJsonPath)).toBe(true);

      const out = await adapter.run({
        language: "python3",
        command: ["python3", "-"],
        stdin: [
          "import json, os",
          "secret = os.environ.get('BETTER_AUTH_SECRET')",
          "fs_readable = False",
          "try:",
          `    open(${JSON.stringify(pkgJsonPath)}).read()`,
          "    fs_readable = True",
          "except Exception:",
          "    fs_readable = False",
          "print(json.dumps({'secret': secret, 'fs_readable': fs_readable}))",
        ].join("\n"),
      });

      expect(out.exitCode).toBe(0);
      expect(JSON.parse(out.stdout)).toEqual({
        secret: null,
        fs_readable: false,
      });
    }, 30_000);

    it("blocks Pyodide `import js` and `import pyodide_js` bridge escapes", async () => {
      const adapter = new WasmSandboxAdapter();

      const jsEscape = await adapter.run({
        language: "python3",
        command: ["python3", "-"],
        stdin: [
          "import js",
          "proc = js.globalThis.process",
          "print(proc.getBuiltinModule('fs').readdirSync('/'))",
        ].join("\n"),
      });
      expect(jsEscape.exitCode).toBe(1);
      expect(jsEscape.stderr).toMatch(/ModuleNotFoundError|import of js halted/i);

      const pyodideJsEscape = await adapter.run({
        language: "python3",
        command: ["python3", "-"],
        stdin: [
          "import pyodide_js",
          "print(pyodide_js.ffi.constructor.constructor)",
        ].join("\n"),
      });
      expect(pyodideJsEscape.exitCode).toBe(1);
      expect(pyodideJsEscape.stderr).toMatch(/ModuleNotFoundError|import of pyodide_js halted/i);
    }, 30_000);

    it("kills infinite loops when timeoutMs expires", async () => {
      const adapter = new WasmSandboxAdapter();
      const out = await adapter.run({
        language: "python3",
        command: ["python3", "-"],
        stdin: "while True:\n    pass\n",
        timeoutMs: 2500,
      });

      expect(out.exitCode).toBe(124);
      expect(out.termination).toBe("timeout");
    }, 15_000);
  },
);
