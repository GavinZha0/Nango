// File-backed configuration store persisted to ~/NangoSpace/config/settings.yaml.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AuthorizedPathSchema,
  CONFIG_DEFAULTS,
  CONFIG_KEYS,
  NangoError,
  isConfigKey,
  type AuthorizedPath,
  type ConfigKey,
  type ConfigValues,
} from "@nango/shared";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";

export class ConfigStore {
  readonly filePath: string;
  private overrides: Partial<ConfigValues> = {};
  private previousValues: Partial<ConfigValues> = {};

  constructor(spaceDir: string) {
    this.filePath = join(spaceDir, "config", "settings.yaml");
    this.reload();
  }

  reload(): ConfigValues {
    this.overrides = {};
    this.previousValues = {};
    if (!existsSync(this.filePath)) return this.getAll();
    const raw = parseYaml(readFileSync(this.filePath, "utf8"));
    if (raw && typeof raw === "object") {
      const obj = raw as Record<string, unknown>;
      for (const [k, v] of Object.entries(obj)) {
        if (isConfigKey(k)) {
          this.overrides[k] = this.coerce(k, v) as never;
        }
      }
      if (obj.previous && typeof obj.previous === "object") {
        for (const [k, v] of Object.entries(obj.previous as Record<string, unknown>)) {
          if (isConfigKey(k)) {
            this.previousValues[k] = this.coerce(k, v) as never;
          }
        }
      }
    }
    return this.getAll();
  }

  get<K extends ConfigKey>(key: K): ConfigValues[K] {
    const val = this.overrides[key];
    return (val !== undefined ? val : CONFIG_DEFAULTS[key].defaultValue) as ConfigValues[K];
  }

  getAll(): ConfigValues {
    const out = {} as Record<string, unknown>;
    for (const k of CONFIG_KEYS) {
      out[k] = this.get(k);
    }
    return out as ConfigValues;
  }

  getPreviousValues(): Partial<ConfigValues> {
    return { ...this.previousValues };
  }

  getAuthorizedPaths(): AuthorizedPath[] {
    const raw = this.get("host.authorized_paths");
    try {
      return z.array(AuthorizedPathSchema).parse(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  patch(updates: Record<string, unknown>): ConfigValues {
    for (const [key, val] of Object.entries(updates)) {
      if (!isConfigKey(key)) {
        throw new NangoError("INVALID_STATE", `Unknown config key: '${key}'`);
      }
      const prev = this.get(key);
      const next =
        val === null || val === undefined
          ? CONFIG_DEFAULTS[key].defaultValue
          : this.coerce(key, val);
      if (prev !== next) {
        this.previousValues[key] = prev as never;
      }
      if (val === null || val === undefined) {
        delete this.overrides[key];
      } else {
        this.overrides[key] = next as never;
      }
    }
    this.save();
    return this.getAll();
  }

  private coerce<K extends ConfigKey>(key: K, value: unknown): ConfigValues[K] {
    const spec = CONFIG_DEFAULTS[key];
    if (spec.valueType === "boolean") {
      if (typeof value === "boolean") return value as ConfigValues[K];
      if (value === "true" || value === "false") return (value === "true") as ConfigValues[K];
      throw new NangoError("INVALID_STATE", `Config '${key}' expects a boolean`);
    }
    if (spec.valueType === "number") {
      const n = typeof value === "number" ? value : Number(value);
      const min = "min" in spec && typeof spec.min === "number" ? spec.min : undefined;
      const max = "max" in spec && typeof spec.max === "number" ? spec.max : undefined;
      if (
        !Number.isFinite(n) ||
        (min !== undefined ? n < min : n <= 0) ||
        (max !== undefined && n > max)
      ) {
        const expected =
          min !== undefined && max !== undefined
            ? `between ${min} and ${max}`
            : min !== undefined
              ? `>= ${min}`
              : "a positive number";
        throw new NangoError("INVALID_STATE", `Config '${key}' expects ${expected}`);
      }
      return n as ConfigValues[K];
    }
    const str = String(value);
    if ("options" in spec && spec.options && !(spec.options as readonly string[]).includes(str)) {
      throw new NangoError(
        "INVALID_STATE",
        `Config '${key}' must be one of: ${spec.options.join(", ")}`,
      );
    }
    if (key === "host.authorized_paths") {
      z.array(AuthorizedPathSchema).parse(JSON.parse(str));
    }
    return str as ConfigValues[K];
  }

  private save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    const doc: Record<string, unknown> = { ...this.overrides };
    if (Object.keys(this.previousValues).length > 0) {
      doc.previous = this.previousValues;
    }
    writeFileSync(tmp, stringifyYaml(doc), "utf8");
    renameSync(tmp, this.filePath);
  }
}
