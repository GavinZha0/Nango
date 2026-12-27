// Minimal, single-source user/runtime configuration defaults.
// Internal tuning knobs stay as code defaults; only meaningful user/runtime options live here.
import { z } from "zod";

export type ConfigValueType = "string" | "number" | "boolean";

export interface ConfigEntrySpec {
  readonly key: ConfigKey;
  readonly defaultValue: string | number | boolean;
  readonly valueType: ConfigValueType;
  readonly description: string;
  readonly options?: readonly string[];
  readonly min?: number;
  readonly max?: number;
}

export const AuthorizedPathSchema = z.object({
  path: z.string().min(1),
  access: z.enum(["ro", "rw"]).default("ro"),
  label: z.string().optional(),
});
export type AuthorizedPath = z.infer<typeof AuthorizedPathSchema>;

export const CONFIG_DEFAULTS = {
  "host.authorized_paths": {
    defaultValue: "[]",
    valueType: "string",
    description:
      "JSON array of extra authorized directories: [{ path, access: 'ro'|'rw', label? }]",
  },
  "host.shell.enabled": {
    defaultValue: true,
    valueType: "boolean",
    description: "Enable local non-interactive CLI execution (run_cmd)",
  },
  "host.shell.timeout_sec": {
    defaultValue: 60,
    valueType: "number",
    description: "Default timeout in seconds for local CLI commands (1-600)",
  },
  "host.shell.default_shell": {
    defaultValue: "auto",
    valueType: "string",
    options: ["auto", "powershell", "cmd", "bash", "zsh", "sh"],
    description: "Preferred shell interpreter for run_cmd",
  },
  "mcp.discovery_timeout_sec": {
    defaultValue: 10,
    valueType: "number",
    description: "Timeout in seconds for MCP server tool discovery",
  },
  "mcp.execution_timeout_sec": {
    defaultValue: 60,
    valueType: "number",
    description: "Timeout in seconds for individual MCP tool calls",
  },
  "mcp.keep_alive_interval_sec": {
    defaultValue: 0,
    valueType: "number",
    min: 0,
    max: 600,
    description: "Keep-alive ping interval in seconds for HTTP MCP servers (0 = disabled, max 600)",
  },
  "sandbox.mode": {
    defaultValue: "wasm",
    valueType: "string",
    options: ["wasm", "opensandbox"],
    description:
      "Code execution sandbox backend (wasm = offline Pyodide default, opensandbox = OpenSandbox code-interpreter)",
  },
  "sandbox.timeout_sec": {
    defaultValue: 60,
    valueType: "number",
    description: "Default execution timeout in seconds for sandboxed code (5-300)",
  },
  "sandbox.wasm.max_rss_mb": {
    defaultValue: 2048,
    valueType: "number",
    description: "Memory ceiling in MB for Pyodide WASM worker processes (256-8192)",
  },
  "sandbox.wasm.pyodide_version": {
    defaultValue: "314.0.8",
    valueType: "string",
    description: "Pyodide WASM release version downloaded from jsDelivr CDN (e.g. 314.0.8)",
  },
  "sandbox.opensandbox.url": {
    defaultValue: "http://127.0.0.1:8080",
    valueType: "string",
    description: "OpenSandbox server URL (e.g. http://127.0.0.1:8080)",
  },
  "sandbox.opensandbox.image": {
    defaultValue: "opensandbox/code-interpreter:latest",
    valueType: "string",
    description: "Container image for OpenSandbox sessions",
  },
  "sandbox.opensandbox.api_key_ref": {
    defaultValue: "",
    valueType: "string",
    description: "Optional credential name in Vault for OpenSandbox API authentication",
  },
  "sandbox.opensandbox.ttl_sec": {
    defaultValue: 900,
    valueType: "number",
    description: "Idle TTL in seconds for per-session OpenSandbox containers (60-7200)",
  },
} as const;

export type ConfigKey = keyof typeof CONFIG_DEFAULTS;
export type ConfigValues = {
  [K in ConfigKey]: (typeof CONFIG_DEFAULTS)[K]["defaultValue"] extends boolean
    ? boolean
    : (typeof CONFIG_DEFAULTS)[K]["defaultValue"] extends number
      ? number
      : string;
};

export const CONFIG_KEYS = Object.keys(CONFIG_DEFAULTS) as ConfigKey[];

export function isConfigKey(key: string): key is ConfigKey {
  return key in CONFIG_DEFAULTS;
}
