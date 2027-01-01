// Built-in Sandbox ToolProvider: run_code and run_skill_script (isolated, read-only data mounts).
import { readSkillScriptFile, resolveBoundSkill } from "@nango/kernel";
import {
  NangoError,
  type CapabilityGrant,
  type SandboxOutputRef,
  type SkillDefinition,
  type ToolDefinition,
  type ToolExecContext,
  type ToolProvider,
} from "@nango/shared";
import { createSandboxGuards } from "./guard.js";
import type { ISandboxAdapter, SandboxLanguage, SandboxOutput, SandboxRawOutput } from "./types.js";

export interface SandboxToolProviderOptions {
  adapter?: ISandboxAdapter;
  getAdapter?: () => ISandboxAdapter;
  getSkills?: () => ReadonlyMap<string, SkillDefinition>;
  getAgentSkills?: (agentId: string) => readonly string[] | undefined;
  promoteOutputs?: (
    rawOutputs: readonly SandboxRawOutput[],
    ctx: ToolExecContext,
  ) => Promise<SandboxOutputRef[]>;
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
              description:
                "Python packages to install before running (use this instead of `pip install` in code; the container enforces PEP 668)",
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
          ? "Execute Python or JavaScript code in an isolated OpenSandbox container (no host mount, per-session stateful reuse, network enabled). Install Python packages via the `packages` parameter (do NOT run bare `pip install` inside code due to PEP 668). For Canvas deliverables, use pre-injected `nango` (also importable via `import nango` / `from nango import emit_image`): `nango.emit(values)` for JSON, `nango.emit_image(fig_or_path, title?)` / `nango.emit_chart(fig, title?)` / `nango.emit_table(df, name?, title?)` (or `plt.show()`), then pass the returned `outputs[].ref` to `render_image(ref)` / `render_chart(ref)` / `render_table(ref)` (never pass sandbox `/work/...` paths to `render_image(path)`)."
          : "Execute Python code in an offline, isolated WASM sandbox (no host files, no network; includes numpy, pandas, pyarrow, duckdb, matplotlib, scipy, scikit-learn). Use pre-injected `nango` (or `from nango import emit_image`): `nango.emit(values)` for JSON, `nango.emit_image(fig_or_path, title?)` / `nango.emit_chart(fig, title?)` / `nango.emit_table(df, name?, title?)` (or `plt.show()`), then pass the returned `outputs[].ref` to `render_image(ref)` / `render_chart(ref)` / `render_table(ref)`.",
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

  private async finalizeOutput(res: SandboxOutput, ctx: ToolExecContext): Promise<SandboxOutput> {
    if (!res.rawOutputs || res.rawOutputs.length === 0) return res;
    const { rawOutputs, ...rest } = res;
    if (!this.opts.promoteOutputs) return rest;
    const outputs = await this.opts.promoteOutputs(rawOutputs, ctx);
    return outputs.length > 0 ? { ...rest, outputs } : rest;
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
      const res = await adapter.run({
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
      return await this.finalizeOutput(res, ctx);
    }

    if (toolName === "run_skill_script") {
      const skillRef = String(input.skill ?? "").trim();
      const filename = String(input.path ?? "")
        .replace(/\\/g, "/")
        .replace(/^\/+/, "");
      const skill = resolveBoundSkill(
        this.opts.getSkills?.(),
        this.opts.getAgentSkills?.(ctx.agentId),
        skillRef,
      );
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
      const { rawBytes, sha256: scriptSha256 } = readSkillScriptFile(skill, filename);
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
      const finalized = await this.finalizeOutput(res, ctx);
      return { ...finalized, skill: skill.id, script: filename, scriptSha256 };
    }

    throw new NangoError("NOT_FOUND", `Unknown sandbox tool: '${toolName}'`);
  }
}
