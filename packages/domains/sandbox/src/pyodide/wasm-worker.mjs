// Isolated Node 26 --permission child worker executing a single Python script in Pyodide MEMFS.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildPythonBridgePreamble, PYTHON_CAPTURE_OPEN_FIGS } from "../python-bridge.mjs";

function hardenRuntimeBeforeUserCode() {
  const blockedNetwork = () => {
    throw new Error("Network access is disabled inside the offline WASM sandbox.");
  };

  try {
    Object.defineProperty(globalThis, "fetch", {
      value: () =>
        Promise.reject(new Error("Network access is disabled inside the offline WASM sandbox.")),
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
      params = {},
      packages = [],
      datasets = [],
      inputFiles = [],
    } = job;

    const pyodideEntry = pathToFileURL(path.join(runtimeDir, "pyodide.mjs")).href;
    const { loadPyodide } = await import(pyodideEntry);

    // QUIRK: Emscripten NODEFS.staticInit() calls process.binding("constants")["fs"],
    // which Node --permission blocks. Shim only "constants" during loadPyodide and restore right after.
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
      const cleanRel = String(file.relPath ?? "")
        .replace(/\\/g, "/")
        .replace(/^\/+/, "");
      if (!cleanRel || cleanRel.split("/").some((s) => s === ".." || s === "." || s === "")) {
        throw new Error(`Invalid sandbox input file path: '${file.relPath}'`);
      }
      const dest = `/work/${cleanRel}`;
      pyodide.FS.mkdirTree(path.posix.dirname(dest));
      pyodide.FS.writeFile(dest, Buffer.from(file.base64, "base64"));
    }

    hardenRuntimeBeforeUserCode();

    // Pre-import pyarrow before locking out sys.modules['js'] so its Emscripten probe succeeds
    // under the empty jsglobals: Object.create(null) sandbox, then seal bridge modules for user code.
    if (Array.isArray(packages) && packages.includes("pyarrow")) {
      await pyodide.runPythonAsync("import pyarrow");
    }

    const paramsJson = JSON.stringify(params ?? {});
    const preamble = buildPythonBridgePreamble(paramsJson, { sealPyodide: true });

    await pyodide.runPythonAsync(preamble);
    await pyodide.runPythonAsync(code);

    // Auto-capture any matplotlib figures left open after script completion (Jupyter-inline style).
    await pyodide.runPythonAsync(PYTHON_CAPTURE_OPEN_FIGS);

    const emittedJson = await pyodide.runPythonAsync(
      "_nango_json.dumps(_nango_emitted, default=str)",
    );
    let emittedValues;
    if (typeof emittedJson === "string" && emittedJson.length <= 65536) {
      const parsed = JSON.parse(emittedJson);
      if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
        emittedValues = parsed;
      }
    }

    const outputsJson = await pyodide.runPythonAsync("_nango_json.dumps(_nango_outputs)");
    let rawOutputs;
    if (typeof outputsJson === "string" && outputsJson.length > 2) {
      const parsed = JSON.parse(outputsJson);
      if (Array.isArray(parsed) && parsed.length > 0) {
        rawOutputs = parsed;
      }
    }

    clearInterval(rssTimer);
    sendIpc({
      type: "done",
      exitCode: 0,
      stdout: stdoutLines.join("\n"),
      stderr: stderrLines.join("\n"),
      emittedValues,
      rawOutputs,
    });
    process.exit(0);
  } catch (err) {
    clearInterval(rssTimer);
    const msg = err instanceof Error ? err.message : String(err);
    stderrLines.push(msg);
    sendIpc({
      type: "done",
      exitCode: 1,
      stdout: stdoutLines.join("\n"),
      stderr: stderrLines.join("\n"),
    });
    process.exit(1);
  }
});
