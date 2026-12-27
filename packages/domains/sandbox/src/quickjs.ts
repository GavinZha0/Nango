// Zero-I/O QuickJS WASM sandbox for deterministic JS test assertions and Codeflow orchestration.
import { getQuickJS, type QuickJSWASMModule } from "quickjs-emscripten";

export interface QuickJsExecOptions {
  timeoutMs?: number;
  memoryLimitMb?: number;
}

export interface QuickJsAssertionResult {
  ok: boolean;
  passed: boolean;
  value?: unknown;
  error?: string;
  durationMs: number;
}

export interface QuickJsScriptResult {
  ok: boolean;
  value?: unknown;
  logs: string[];
  error?: string;
  durationMs: number;
}

let cachedModule: Promise<QuickJSWASMModule> | null = null;

function loadQuickJs(): Promise<QuickJSWASMModule> {
  if (!cachedModule) {
    cachedModule = getQuickJS();
  }
  return cachedModule;
}

export async function runQuickJsScript(
  code: string,
  context: Record<string, unknown> = {},
  opts: QuickJsExecOptions = {},
): Promise<QuickJsScriptResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(50, Math.min(30_000, opts.timeoutMs ?? 2_000));
  const memoryBytes = Math.max(4, Math.min(128, opts.memoryLimitMb ?? 32)) * 1024 * 1024;
  const logs: string[] = [];

  const QuickJS = await loadQuickJs();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(memoryBytes);
  runtime.setMaxStackSize(512 * 1024);
  const deadline = Date.now() + timeoutMs;
  runtime.setInterruptHandler(() => Date.now() > deadline);

  const vm = runtime.newContext();
  try {
    // Expose minimal console.log capturing bounded strings (zero host I/O).
    const logFn = vm.newFunction("log", (...args) => {
      if (logs.length >= 200) return;
      const line = args
        .map((h) => {
          const val = vm.dump(h);
          return typeof val === "string" ? val : JSON.stringify(val);
        })
        .join(" ");
      logs.push(line.slice(0, 4096));
    });
    const consoleObj = vm.newObject();
    vm.setProp(consoleObj, "log", logFn);
    vm.setProp(vm.global, "console", consoleObj);
    consoleObj.dispose();
    logFn.dispose();

    // Inject serialized read-only context variables.
    const serializedCtx = JSON.stringify(context ?? {});
    const ctxHandle = vm.newString(serializedCtx);
    vm.setProp(vm.global, "__NANGO_RAW_CTX__", ctxHandle);
    ctxHandle.dispose();

    const setup = vm.evalCode(
      `const ctx = Object.freeze(JSON.parse(__NANGO_RAW_CTX__)); delete globalThis.__NANGO_RAW_CTX__;`,
    );
    if (setup.error) {
      const errVal = vm.dump(setup.error);
      setup.error.dispose();
      return {
        ok: false,
        logs,
        error: `Context setup error: ${String(errVal)}`,
        durationMs: Date.now() - startedAt,
      };
    }
    setup.value.dispose();

    const wrapped = `(function(ctx) {\n${code}\n})(ctx);`;
    const evalRes = vm.evalCode(wrapped);
    if (evalRes.error) {
      const errObj = vm.dump(evalRes.error) as { message?: string; name?: string } | string;
      evalRes.error.dispose();
      const timedOut = Date.now() > deadline;
      const msg = timedOut
        ? `QuickJS execution timed out after ${timeoutMs}ms`
        : typeof errObj === "object" && errObj?.message
          ? `${errObj.name ?? "Error"}: ${errObj.message}`
          : String(errObj);
      return { ok: false, logs, error: msg, durationMs: Date.now() - startedAt };
    }

    const value = vm.dump(evalRes.value);
    evalRes.value.dispose();
    return { ok: true, value, logs, durationMs: Date.now() - startedAt };
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

// Strict boolean assertion runner for automated test suites (ADR-0004).
export async function evaluateJsAssertion(
  code: string,
  context: Record<string, unknown> = {},
  opts: QuickJsExecOptions = {},
): Promise<QuickJsAssertionResult> {
  const trimmed = code.trim();
  const body = /\breturn\b/.test(trimmed) ? trimmed : `return Boolean(${trimmed});`;
  const res = await runQuickJsScript(body, context, opts);
  if (!res.ok) {
    return { ok: false, passed: false, error: res.error, durationMs: res.durationMs };
  }
  if (typeof res.value !== "boolean") {
    return {
      ok: false,
      passed: false,
      value: res.value,
      error: `Assertion must return a boolean, got ${typeof res.value}.`,
      durationMs: res.durationMs,
    };
  }
  return { ok: true, passed: res.value, value: res.value, durationMs: res.durationMs };
}
