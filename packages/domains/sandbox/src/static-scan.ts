// Python static security scanner & top-level import extractor for the offline sandbox.

export interface PythonScanResult {
  ok: boolean;
  rule?: string;
  reason?: string;
}

const BANNED_MODULES = new Set([
  "js",
  "pyodide_js",
  "_pyodide_core",
  "pyodide",
  "ctypes",
  "cffi",
  "subprocess",
  "multiprocessing",
  "socket",
  "ftplib",
  "smtplib",
  "telnetlib",
  "xmlrpc",
  "webbrowser",
]);

const BANNED_QUALIFIED_PREFIXES = [
  "http.client",
  "urllib.request",
  "urllib.urlopen",
  "os.system",
  "os.popen",
];

const DYNAMIC_BRIDGE_RE =
  /(?:__import__|import_module)\s*\(\s*['"](?:js|pyodide_js|_pyodide_core|ctypes|subprocess|socket)['"]\s*\)/;

export function extractPythonImports(code: string): string[] {
  const found = new Set<string>();
  for (const rawLine of code.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    const fromMatch = line.match(/^from\s+([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*)\s+import\b/);
    if (fromMatch?.[1]) {
      found.add(fromMatch[1]);
      found.add(fromMatch[1].split(".")[0]!);
      continue;
    }

    const importMatch = line.match(/^import\s+(.+)$/);
    if (importMatch?.[1]) {
      for (const part of importMatch[1].split(",")) {
        const mod = part
          .trim()
          .split(/\s+as\s+/)[0]
          ?.trim();
        if (mod && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(mod)) {
          found.add(mod);
          found.add(mod.split(".")[0]!);
        }
      }
    }
  }
  return [...found];
}

export function scanPythonCode(code: string): PythonScanResult {
  if (!code.trim()) {
    return { ok: false, rule: "empty_code", reason: "Python code is empty." };
  }
  if (code.includes("\0")) {
    return { ok: false, rule: "nul_byte", reason: "Python code contains NUL bytes." };
  }

  const imports = extractPythonImports(code);
  for (const mod of imports) {
    const root = mod.split(".")[0]!;
    if (BANNED_MODULES.has(root)) {
      return {
        ok: false,
        rule: "banned_module",
        reason: `Importing '${mod}' is forbidden inside the offline sandbox.`,
      };
    }
    for (const prefix of BANNED_QUALIFIED_PREFIXES) {
      if (mod === prefix || mod.startsWith(`${prefix}.`)) {
        return {
          ok: false,
          rule: "banned_module",
          reason: `Importing '${mod}' is forbidden inside the offline sandbox.`,
        };
      }
    }
  }

  for (const line of code.split(/\r?\n/)) {
    const clean = line.replace(/#.*$/, "");
    if (DYNAMIC_BRIDGE_RE.test(clean)) {
      return {
        ok: false,
        rule: "dynamic_banned_import",
        reason: "Dynamic import of restricted bridge/system modules is forbidden in the sandbox.",
      };
    }
    if (/\bos\.(?:system|popen|exec[lv]p?e?|spawn[lv]p?e?|fork)\s*\(/.test(clean)) {
      return {
        ok: false,
        rule: "banned_os_exec",
        reason: "OS process execution calls are forbidden inside the offline sandbox.",
      };
    }
  }

  return { ok: true };
}
