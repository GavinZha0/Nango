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
    description: "Keep-alive ping interval in seconds for HTTP MCP servers (0 = disabled, max 600)",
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
