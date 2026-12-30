// Built-in Sandbox ToolProvider: run_code and run_skill_script (isolated, read-only data mounts).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isWithinRoot } from "@nango/kernel";
import {
  NangoError,
  type CapabilityGrant,
  type SkillDefinition,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";
import { createSandboxGuards } from "./guard.js";
import type { ISandboxAdapter, SandboxLanguage } from "./types.js";

export interface SandboxToolProviderOptions {
  adapter?: ISandboxAdapter;
  getAdapter?: () => ISandboxAdapter;
  getSkills?: () => ReadonlyMap<string, SkillDefinition>;
  getAgentSkills?: (agentId: string) => readonly string[] | undefined;
}

export class SandboxToolProvider implements ToolProvider {
  readonly namespace = "sandbox";
  private readonly opts: SandboxToolProviderOptions;

  constructor(opts: SandboxToolProviderOptions) {
    this.opts = opts;
  }

  guards() {
    return createSandboxGuards({
      getSandboxMode: () => this.resolveAdapter().mode,
    });
  }

  private resolveAdapter(): ISandboxAdapter {
    const adapter = this.opts.getAdapter?.() ?? this.opts.adapter;
    if (!adapter) {
      throw new NangoError("INTERNAL", "No sandbox adapter configured.");
    }
    return adapter;
  }

  private hasPythonSkillScripts(caps: CapabilityGrant): boolean {
    const refs = caps.skills ?? [];
    if (refs.length === 0 || !this.opts.getSkills) return false;
    const skills = this.opts.getSkills();
    for (const ref of refs) {
      const sk = skills.get(ref) ?? [...skills.values()].find((s) => s.name === ref);
      if (sk && sk.files.some((f) => f.startsWith("scripts/") && f.endsWith(".py"))) {
        return true;
      }
    }
    return false;
  }

  async listTools(caps: CapabilityGrant): Promise<ToolDefinition[]> {
    const explicitlyAllowed =
      !caps.allowedTools ||
      caps.allowedTools.includes("run_code") ||
      caps.allowedTools.includes("sandbox");
    const hasDataSources = (caps.dataSources?.length ?? 0) > 0;
    if (!explicitlyAllowed && !hasDataSources) return [];

    const adapter = this.resolveAdapter();
    const isOpenSandbox = adapter.mode === "opensandbox";
    const runCodeProps: Record<string, unknown> = {
      code: { type: "string", minLength: 1, description: "Source code to execute" },
      ...(isOpenSandbox
        ? {
            language: {
              type: "string",
              enum: ["python", "javascript"],
              description: "Execution language (default 'python')",
            },
            packages: {
              type: "array",
              items: { type: "string" },
              description: "Optional Python packages to pip-install dynamically",
            },
          }
        : {}),
      ...(hasDataSources
        ? {
            datasets: {
              type: "array",
              items: { type: "string" },
              description: "Dataset slot names to mount read-only at ./tmp/data/<name>/",
            },
          }
        : {}),
      params: {
        type: "object",
        description: "Optional JSON parameters exposed as `params`",
      },
    };
    const tools: ToolDefinition[] = [
      {
        name: "run_code",
        description: isOpenSandbox
          ? "Execute Python or JavaScript code in an isolated OpenSandbox container (no host files, per-session stateful reuse, network enabled). Call nango.emit(values) to return structured JSON."
          : "Execute Python code in an offline, isolated WASM sandbox (no host files, no network; includes numpy, pandas, pyarrow, duckdb, matplotlib, scipy, scikit-learn). Call nango.emit(values) to return structured JSON.",
        inputSchema: {
          type: "object",
          properties: runCodeProps,
          required: ["code"],
        },
        isWrite: false,
        riskLevel: "low",
      },
    ];

    if (this.hasPythonSkillScripts(caps)) {
      tools.push({
        name: "run_skill_script",
        description:
          "Execute a Python script inside a bound skill's scripts/ directory within the isolated sandbox.",
        inputSchema: {
          type: "object",
          properties: {
            skill: { type: "string", description: "Skill id or name" },
            path: {
              type: "string",
              description: "Script path relative to skill directory (e.g. scripts/analyze.py)",
            },
            ...(hasDataSources ? { datasets: { type: "array", items: { type: "string" } } } : {}),
            params: { type: "object" },
          },
          required: ["skill", "path"],
        },
        isWrite: false,
        riskLevel: "low",
      });
    }

    return tools;
  }

  async invoke(toolName: string, args: unknown, ctx: ToolExecContext): Promise<unknown> {
    const adapter = this.resolveAdapter();
    const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    const datasets = Array.isArray(input.datasets) ? input.datasets.map(String) : [];
    const packages = Array.isArray(input.packages) ? input.packages.map(String) : undefined;
    const language: SandboxLanguage = input.language === "javascript" ? "javascript" : "python";
    const params =
      input.params && typeof input.params === "object"
        ? (input.params as Record<string, unknown>)
        : undefined;
    const timeoutMs = ctx.timeoutMs;

    if (toolName === "run_code") {
      const code = String(input.code ?? "");
      if (!code.trim()) throw new NangoError("INVALID_STATE", "code is required.");
      if (language === "javascript" && adapter.mode === "wasm") {
        throw new NangoError(
          "INVALID_STATE",
          "JavaScript execution requires sandbox.mode = 'opensandbox'.",
        );
      }
      return await adapter.run({
        code,
        language,
        packages,
        datasets,
        params,
        timeoutMs,
        sessionId: ctx.sessionId,
        userId: ctx.userId,
        signal: ctx.signal,
      });
    }

    if (toolName === "run_skill_script") {
      const skillRef = String(input.skill ?? "").trim();
      const filename = String(input.path ?? "")
        .replace(/\\/g, "/")
        .replace(/^\/+/, "");
      const skills = this.opts.getSkills?.();
      const skill =
        skills?.get(skillRef) ?? [...(skills?.values() ?? [])].find((s) => s.name === skillRef);
      const boundSkills = this.opts.getAgentSkills?.(ctx.agentId);
      const skillAllowed =
        !boundSkills ||
        (skill != null && (boundSkills.includes(skill.id) || boundSkills.includes(skill.name)));
      if (!skill || !skillAllowed) {
        throw new NangoError("NOT_FOUND", `Skill not found: '${skillRef}'`);
      }
      // CONTRACT: Never silently downgrade SSH/DB skill scripts into the local WASM sandbox.
      if (skill.scriptsOnSsh.includes(filename)) {
        throw new NangoError(
          "POLICY_DENIED",
          `SSH_SCRIPT: '${filename}' is declared in scripts-on-ssh; run it via run_skill_script_on_ssh instead.`,
        );
      }
      if (skill.scriptsOnDb.includes(filename)) {
        throw new NangoError(
          "POLICY_DENIED",
          `DB_SCRIPT: '${filename}' is declared in scripts-on-db; run it via run_skill_sql_on_db instead.`,
        );
      }
      if (!filename.startsWith("scripts/") || !filename.endsWith(".py")) {
        throw new NangoError(
          "POLICY_DENIED",
          `Only Python scripts under scripts/ are supported in WASM sandbox (got '${filename}').`,
        );
      }
      const absPath = join(skill.dirPath, filename);
      if (!isWithinRoot(skill.dirPath, absPath) || !existsSync(absPath)) {
        throw new NangoError("NOT_FOUND", `Skill script not found: '${filename}'`);
      }
      const rawBytes = readFileSync(absPath);
      const scriptSha256 = createHash("sha256").update(rawBytes).digest("hex");
      const code = rawBytes.toString("utf8");
      const res = await adapter.run({
        code,
        language: "python",
        datasets,
        params,
        timeoutMs,
        sessionId: ctx.sessionId,
        userId: ctx.userId,
        signal: ctx.signal,
      });
      return { ...res, skill: skill.id, script: filename, scriptSha256 };
    }

    throw new NangoError("NOT_FOUND", `Unknown sandbox tool: '${toolName}'`);
  }
}
