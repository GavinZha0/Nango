/**
 * Isolated Node 24 child worker for executing a single Python script in Pyodide.
 *
 * Spawned with `node --permission --allow-fs-read=<runtimeDir> --allow-fs-read=<workerDir>`
 * (no write permission, no child_process, no addons, no worker_threads, empty host env).
 * Communicates solely over Node IPC (`process.send` / `process.on("message")`).
 */

import path from "node:path";
import { pathToFileURL } from "node:url";

const SANDBOX_PARAMS_ENV_KEY = "__PARAMS__";

/**
 * Harden the JS bridge & network globals before user Python code runs.
 * Node's `--permission` already hard-blocks `fs`, `child_process`, `addons`,
 * and `process.binding`; this adds defense-in-depth against `import js` and
 * outbound network calls.
 */
function hardenRuntimeBeforeUserCode() {
  const blockedNetwork = () => {
    throw new Error("Network access is disabled inside the WASM sandbox.");
  };

  try {
    Object.defineProperty(globalThis, "fetch", {
      value: () => Promise.reject(new Error("Network access is disabled inside the WASM sandbox.")),
      writable: false,
      configurable: false,
    });
  } catch {
    // Ignore if already non-configurable.
  }

  if (typeof process.getBuiltinModule === "function") {
    for (const modName of ["http", "https", "net", "tls", "dgram", "dns"]) {
      try {
        const mod = process.getBuiltinModule(modName);
        if (!mod || typeof mod !== "object") continue;
        for (const fnName of [
          "request",
          "get",
          "connect",
          "createConnection",
          "createServer",
          "createSocket",
          "lookup",
          "resolve",
        ]) {
          if (typeof mod[fnName] === "function") {
            try {
              mod[fnName] = blockedNetwork;
            } catch {
              // Ignore read-only properties.
            }
          }
        }
        if (mod.Socket?.prototype?.connect) {
          try {
            mod.Socket.prototype.connect = blockedNetwork;
          } catch {
            // Ignore read-only prototypes.
          }
        }
      } catch {
        // Ignore unavailable builtin modules.
      }
    }
  }
}

function sendIpc(payload) {
  if (typeof process.send === "function") {
    process.send(payload);
  }
}

function startRssHeartbeat() {
  const timer = setInterval(() => {
    sendIpc({ type: "rss", rssBytes: process.memoryUsage().rss });
  }, 250);
  timer.unref?.();
  return timer;
}

process.once("message", async (job) => {
  const rssTimer = startRssHeartbeat();
  const stdoutLines = [];
  const stderrLines = [];

  try {
    const {
      runtimeDir,
      code = "",
      env = {},
      packages = [],
      datasets = [],
      inputFiles = [],
    } = job;

    const pyodideEntry = pathToFileURL(path.join(runtimeDir, "pyodide.mjs")).href;
    const { loadPyodide } = await import(pyodideEntry);

    // QUIRK: Emscripten's NODEFS.staticInit() calls `process.binding("constants")["fs"]`
    // solely to read `O_*` open-flag numbers, which Node 24's `--permission` blocks.
    // Shim only `"constants"` during `loadPyodide` init and restore immediately after.
    const fsMod = process.getBuiltinModule("fs");
    const origBinding = process.binding;
    process.binding = (name) =>
      name === "constants" ? { fs: fsMod.constants } : origBinding.call(process, name);

    let pyodide;
    try {
      pyodide = await loadPyodide({
        indexURL: runtimeDir,
        stdout: (line) => stdoutLines.push(String(line)),
        stderr: (line) => stderrLines.push(String(line)),
        jsglobals: Object.create(null),
      });
    } finally {
      process.binding = origBinding;
    }

    if (Array.isArray(packages) && packages.length > 0) {
      await pyodide.loadPackage(packages);
    }

    // Prepare pure in-memory virtual workspace (/work + /work/tmp/data/<dataset>/...).
    pyodide.FS.mkdirTree("/work/tmp/data");

    for (const ds of datasets) {
      const dsRoot = `/work/tmp/data/${ds.name}`;
      pyodide.FS.mkdirTree(dsRoot);
      for (const file of ds.files) {
        const dest = `${dsRoot}/${file.relPath}`;
        pyodide.FS.mkdirTree(path.posix.dirname(dest));
        pyodide.FS.writeFile(dest, Buffer.from(file.base64, "base64"));
      }
    }

    for (const file of inputFiles) {
      const dest = `/work/${file.relPath.replace(/^\/+/, "")}`;
      pyodide.FS.mkdirTree(path.posix.dirname(dest));
      pyodide.FS.writeFile(dest, Buffer.from(file.base64, "base64"));
    }

    hardenRuntimeBeforeUserCode();

    // Build preamble matching ServiceSandboxAdapter's `DATA_DIR` / `params` / `os.environ` contract,
    // and lock out Python's `js` / `pyodide_js` bridge modules before executing user code.
    let preamble =
      `import os as __nango_os, sys as __nango_sys\n` +
      `__nango_os.chdir('/work')\n` +
      `__nango_data_root = './tmp/data'\n` +
      `DATA_DIR = __nango_data_root\n` +
      `params = {}\n` +
      `for __nango_m in ('js', 'pyodide_js', '_pyodide_core'):\n` +
      `    __nango_sys.modules[__nango_m] = None\n`;

    for (const [k, v] of Object.entries(env)) {
      preamble += `__nango_os.environ[${JSON.stringify(k)}] = ${JSON.stringify(String(v))}\n`;
    }

    if (env[SANDBOX_PARAMS_ENV_KEY]) {
      preamble +=
        `import json as __nango_json\n` +
        `try:\n` +
        `    params = __nango_json.loads(__nango_os.environ[${JSON.stringify(SANDBOX_PARAMS_ENV_KEY)}])\n` +
        `except Exception:\n` +
        `    pass\n`;
    }

    await pyodide.runPythonAsync(`${preamble}\n${code}`);

    sendIpc({
      type: "result",
      exitCode: 0,
      stdout: stdoutLines.join("\n"),
      stderr: stderrLines.join("\n"),
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const stderr = [...stderrLines, errMsg].filter(Boolean).join("\n");
    sendIpc({
      type: "result",
      exitCode: 1,
      stdout: stdoutLines.join("\n"),
      stderr,
    });
  } finally {
    clearInterval(rssTimer);
    setTimeout(() => process.exit(0), 20);
  }
});
