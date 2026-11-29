/**
 * Server-only sandbox-adapter registry + selection.
 *
 * Routes dynamically by `sandbox.mode`:
 * - `"service"` (Docker default): external `dify-sandbox` HTTP service.
 * - `"wasm"` (Nango Desktop default): isolated Pyodide WebAssembly worker.
 *
 * See docs/sandbox.md.
 */

import "server-only";

import { getConfig } from "@/lib/config";
import { getEnabledInfrastructureCredentialByProvider } from "@/lib/credentials/lookup";
import type { ISandboxAdapter, SandboxBackend } from "./types";
import { BackendUnavailableError } from "./errors";
import { ServiceSandboxAdapter } from "./adapters/service/adapter.server";
import { WasmSandboxAdapter } from "./adapters/wasm/adapter.server";

export const ADAPTERS: Record<SandboxBackend, ISandboxAdapter> = {
  service: new ServiceSandboxAdapter(),
  wasm: new WasmSandboxAdapter(),
};

/** Resolve configured sandbox mode (`"wasm"` default on Desktop, `"service"` in Docker). */
export function getConfiguredSandboxMode(): SandboxBackend {
  const defaultMode: SandboxBackend =
    process.env.NANGO_DESKTOP === "1" ? "wasm" : "service";
  const raw = getConfig("sandbox.mode", defaultMode).trim().toLowerCase();
  return raw === "wasm" ? "wasm" : "service";
}

let cachedServiceAvailable = false;

/** Reset for tests; never called from production code. */
export function _resetActiveAdapterCache(): void {
  cachedServiceAvailable = false;
}

/**
 * Resolve the active sandbox adapter for the current `sandbox.mode`.
 * Throws `BackendUnavailableError` (fail-closed) when the selected backend is unavailable.
 */
export async function getActiveAdapter(): Promise<ISandboxAdapter> {
  const mode = getConfiguredSandboxMode();

  if (mode === "wasm") {
    const adapter = ADAPTERS.wasm;
    if (!(await adapter.isAvailable())) {
      throw new BackendUnavailableError(
        "wasm",
        "Pyodide WASM sandbox is not ready. Enable `sandbox.wasm.auto_download` or install the runtime in Admin → Config.",
      );
    }
    return adapter;
  }

  const adapter = ADAPTERS.service;
  if (!cachedServiceAvailable) {
    if (!(await adapter.isAvailable())) {
      let hasCred = false;
      try {
        const cred = await getEnabledInfrastructureCredentialByProvider("dify-sandbox");
        hasCred = Boolean(cred?.host?.trim());
      } catch {
        // DB/lookup unavailable in unit tests or early boot; fall through to generic message.
        hasCred = true;
      }
      if (!hasCred) {
        throw new BackendUnavailableError(
          "service",
          "Sandbox service is not configured. Add an enabled 'Dify Sandbox' credential with its service URL in Admin → Credentials.",
        );
      }
      throw new BackendUnavailableError(
        "service",
        "Sandbox service is not reachable. Ensure the external sandbox service is running and verify its URL in Admin → Credentials.",
      );
    }
    cachedServiceAvailable = true;
  }

  return adapter;
}
