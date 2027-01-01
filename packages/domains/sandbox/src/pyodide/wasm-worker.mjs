// Isolated Node 26 --permission child worker executing a single Python script in Pyodide MEMFS.
import path from "node:path";
import { pathToFileURL } from "node:url";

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
    const preamble = `
import base64 as __nango_b64, io as __nango_io, json as __nango_json, os as __nango_os, sys as __nango_sys
__nango_os.chdir('/work')
DATA_DIR = './tmp/data'
params = __nango_json.loads(${JSON.stringify(paramsJson)})
__nango_emitted = {}
__nango_outputs = []
__nango_captured_figs = set()

def __nango_capture_mpl_fig(fig, title=None):
    if id(fig) in __nango_captured_figs:
        return
    __nango_captured_figs.add(id(fig))
    buf = __nango_io.BytesIO()
    mime = "image/webp"
    try:
        fig.savefig(buf, format="webp", dpi=144, bbox_inches="tight", pil_kwargs={"lossless": True, "method": 6})
    except Exception:
        buf = __nango_io.BytesIO()
        mime = "image/png"
        fig.savefig(buf, format="png", dpi=144, bbox_inches="tight")
    __nango_outputs.append({
        "kind": "image",
        "title": title or (fig._suptitle.get_text() if getattr(fig, "_suptitle", None) else None),
        "mimeType": mime,
        "base64": __nango_b64.b64encode(buf.getvalue()).decode("ascii"),
    })

def __nango_install_mpl_hook():
    try:
        import matplotlib as __mpl
        __mpl.use("Agg", force=True)
        import matplotlib.pyplot as __plt
        def __show_hook(*_a, **_kw):
            for __num in list(__plt.get_fignums()):
                __f = __plt.figure(__num)
                __nango_capture_mpl_fig(__f)
                __plt.close(__f)
        __plt.show = __show_hook
    except Exception:
        pass

__nango_install_mpl_hook()

class _NangoBridge:
    def dataset_path(self, name):
        return f"./tmp/data/{name}/part-001.parquet"
    def emit(self, values=None, **kwargs):
        if isinstance(values, dict):
            __nango_emitted.update(values)
        if kwargs:
            __nango_emitted.update(kwargs)
    def emit_image(self, fig_or_path, title=None):
        if isinstance(fig_or_path, str):
            ext = __nango_os.path.splitext(fig_or_path)[1].lower()
            mime_map = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml"}
            if ext not in mime_map:
                raise ValueError(f"Unsupported image extension: {ext}")
            with open(fig_or_path, "rb") as f:
                raw = f.read()
            __nango_outputs.append({"kind": "image", "title": title, "mimeType": mime_map[ext], "base64": __nango_b64.b64encode(raw).decode("ascii")})
            return
        if hasattr(fig_or_path, "savefig"):
            __nango_capture_mpl_fig(fig_or_path, title=title)
            return
        if hasattr(fig_or_path, "save"):
            buf = __nango_io.BytesIO()
            fig_or_path.save(buf, format="WEBP", lossless=True, method=6)
            __nango_outputs.append({"kind": "image", "title": title, "mimeType": "image/webp", "base64": __nango_b64.b64encode(buf.getvalue()).decode("ascii")})
            return
        raise TypeError("emit_image expects a matplotlib Figure, PIL Image, or image file path")
    def emit_chart(self, fig, title=None):
        if hasattr(fig, "to_json"):
            raw_json = fig.to_json()
            parsed = __nango_json.loads(raw_json)
            trace_types = sorted({str(t.get("type", "scatter")) for t in parsed.get("data", []) if isinstance(t, dict)})
            __nango_outputs.append({
                "kind": "plotly",
                "title": title,
                "mimeType": "application/json",
                "traceTypes": trace_types,
                "base64": __nango_b64.b64encode(raw_json.encode("utf-8")).decode("ascii"),
            })
            return
        if isinstance(fig, dict):
            raw_json = __nango_json.dumps(fig, default=str)
            __nango_outputs.append({
                "kind": "echarts",
                "title": title,
                "mimeType": "application/json",
                "base64": __nango_b64.b64encode(raw_json.encode("utf-8")).decode("ascii"),
            })
            return
        raise TypeError("emit_chart expects a Plotly figure or an ECharts option dict")
    def emit_table(self, df, name=None, title=None):
        buf = __nango_io.BytesIO()
        if hasattr(df, "to_parquet"):
            df.to_parquet(buf, index=False)
            cols = [str(c) for c in list(df.columns)]
            row_count = int(len(df))
        elif hasattr(df, "write_parquet"):
            df.write_parquet(buf)
            cols = [str(c) for c in list(df.columns)]
            row_count = int(df.height)
        else:
            raise TypeError("emit_table expects a pandas or polars DataFrame")
        __nango_outputs.append({
            "kind": "table",
            "name": name,
            "title": title,
            "mimeType": "application/vnd.apache.parquet",
            "rowCount": row_count,
            "columns": cols,
            "base64": __nango_b64.b64encode(buf.getvalue()).decode("ascii"),
        })

nango = _NangoBridge()
for __nango_m in ('js', 'pyodide_js', '_pyodide_core'):
    __nango_sys.modules[__nango_m] = None
`;

    await pyodide.runPythonAsync(preamble);
    await pyodide.runPythonAsync(code);

    // Auto-capture any matplotlib figures left open after script completion (Jupyter-inline style).
    await pyodide.runPythonAsync(`
try:
    if 'matplotlib.pyplot' in __nango_sys.modules:
        __plt_end = __nango_sys.modules['matplotlib.pyplot']
        for __num in list(__plt_end.get_fignums()):
            __f = __plt_end.figure(__num)
            __nango_capture_mpl_fig(__f)
            __plt_end.close(__f)
except Exception:
    pass
`);

    const emittedJson = await pyodide.runPythonAsync(
      "__nango_json.dumps(__nango_emitted, default=str)",
    );
    let emittedValues;
    if (typeof emittedJson === "string" && emittedJson.length <= 65536) {
      const parsed = JSON.parse(emittedJson);
      if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
        emittedValues = parsed;
      }
    }

    const outputsJson = await pyodide.runPythonAsync("__nango_json.dumps(__nango_outputs)");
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
