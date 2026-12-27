import {
  SandboxToolProvider,
  evaluateJsAssertion,
  extractPythonImports,
  maskSandboxOutput,
  runQuickJsScript,
  scanPythonCode,
  type ISandboxAdapter,
} from "@nango/domain-sandbox";
import { SecurityGateway } from "@nango/kernel";
import type { SkillDefinition } from "@nango/shared";
import { describe, expect, it } from "vitest";
import { registerDefaultGuards } from "../src/index.js";

describe("QuickJsSandbox, Python static scan, SecurityGateway sandbox-hard, and SandboxToolProvider", () => {
  it("runs deterministic JS assertions in QuickJS WASM with zero host access and timeout/memory guards", async () => {
    const pass = await evaluateJsAssertion("ctx.status === 200 && ctx.items.length === 2", {
      status: 200,
      items: ["a", "b"],
    });
    expect(pass.ok).toBe(true);
    expect(pass.passed).toBe(true);

    const fail = await evaluateJsAssertion("ctx.count > 10", { count: 3 });
    expect(fail.ok).toBe(true);
    expect(fail.passed).toBe(false);

    // Non-boolean return rejected strictly
    const nonBool = await evaluateJsAssertion("return 42;", {});
    expect(nonBool.ok).toBe(false);
    expect(nonBool.error).toMatch(/boolean/i);

    // Zero host globals
    const isolated = await evaluateJsAssertion(
      `typeof process === "undefined" && typeof require === "undefined" && typeof fetch === "undefined"`,
      {},
    );
    expect(isolated.ok).toBe(true);
    expect(isolated.passed).toBe(true);

    // Infinite loop interrupted by deadline
    const loop = await evaluateJsAssertion("while (true) {} return true;", {}, { timeoutMs: 120 });
    expect(loop.ok).toBe(false);
    expect(loop.error).toMatch(/timed out/i);

    // Script captures console.log cleanly
    const script = await runQuickJsScript(
      `console.log("sum", ctx.a + ctx.b); return ctx.a + ctx.b;`,
      { a: 19, b: 23 },
    );
    expect(script.ok).toBe(true);
    expect(script.value).toBe(42);
    expect(script.logs).toEqual(["sum 42"]);
  });

  it("blocks dangerous Python imports/calls and wires sandbox-hard into SecurityGateway", () => {
    const safePy = `
import duckdb
import pandas as pd
from numpy import mean
df = duckdb.sql("SELECT * FROM read_parquet('./tmp/data/orders/part-001.parquet')").df()
nango.emit(total=float(df["amount"].sum()))
`;
    expect(scanPythonCode(safePy).ok).toBe(true);
    expect(extractPythonImports(safePy)).toEqual(
      expect.arrayContaining(["duckdb", "pandas", "numpy"]),
    );

    expect(scanPythonCode("import js\njs.eval('1')").ok).toBe(false);
    expect(scanPythonCode("from pyodide_js import _api").ok).toBe(false);
    expect(scanPythonCode("import subprocess").ok).toBe(false);
    expect(scanPythonCode("import socket").ok).toBe(false);
    expect(scanPythonCode("import os\nos.system('whoami')").ok).toBe(false);
    expect(scanPythonCode(`__import__("js")`).ok).toBe(false);

    const security = new SecurityGateway();
    security.setGrant({
      agentId: "analyst",
      allowWrites: false,
      approvalMode: "auto",
    });
    security.setGrant({
      agentId: "auto-analyst",
      allowWrites: true,
      approvalMode: "never",
    });
    registerDefaultGuards(security, { getSshHosts: () => new Map() });

    // Safe offline Python auto-allows under 'auto'
    expect(
      security.evaluateToolCall({
        toolName: "run_code_in_sandbox",
        args: { code: safePy },
        agentId: "analyst",
        unattended: false,
        workingDir: null,
      }).action,
    ).toBe("allow");

    // Dangerous JS bridge is hard-denied even under 'never'
    expect(
      security.evaluateToolCall({
        toolName: "run_code_in_sandbox",
        args: { code: "import js\njs.fetch('https://evil.example')" },
        agentId: "auto-analyst",
        unattended: true,
        workingDir: null,
      }).action,
    ).toBe("deny");
  });

  it("masks host paths and dynamically mounts run_code_in_sandbox and run_skill_script", async () => {
    const masked = maskSandboxOutput(
      "Reading /work/tmp/data/orders/part-001.parquet from C:\\Users\\dev\\Nango\\data",
      ["C:\\Users\\dev\\Nango\\data"],
    );
    expect(masked).toBe("Reading ./tmp/data/orders/part-001.parquet from <workspace>");

    const fakeAdapter: ISandboxAdapter = {
      mode: "wasm",
      isAvailable: () => true,
      async run(input) {
        return {
          stdout: `ran ${input.datasets?.join(",") ?? ""}`,
          stderr: "",
          exitCode: 0,
          durationMs: 5,
          truncated: false,
          emittedValues: { ok: true },
        };
      },
    };
    const pySkill: SkillDefinition = {
      id: "cohort",
      name: "Cohort",
      description: "",
      version: "1.0.0",
      scriptsOnSsh: ["scripts/probe.py"],
      scriptsOnDb: ["scripts/report.sql"],
      body: "",
      dirPath: "/tmp",
      files: ["scripts/cohort.py", "scripts/probe.py", "scripts/report.sql"],
    };
    const provider = new SandboxToolProvider({
      adapter: fakeAdapter,
      getSkills: () => new Map([[pySkill.id, pySkill]]),
      getAgentSkills: (id) => (id === "a1" ? ["cohort"] : []),
    });

    // Agent with dataSources automatically gets run_code_in_sandbox
    const dsTools = await provider.listTools({
      agentId: "a1",
      allowWrites: false,
      allowedTools: ["read_file"],
      dataSources: ["prod_pg"],
      skills: ["cohort"],
    });
    expect(dsTools.map((t) => t.name).sort()).toEqual(["run_code_in_sandbox", "run_skill_script"]);

    const execCtx = (agentId: string) => ({
      sessionId: "s1",
      taskId: "t1",
      runId: "r1",
      agentId,
      workingDir: null,
      unattended: false,
      signal: new AbortController().signal,
    });
    const out = (await provider.invoke(
      "run_code_in_sandbox",
      { code: "print(1)", datasets: ["orders"] },
      execCtx("a1"),
    )) as { stdout: string; emittedValues?: Record<string, unknown> };
    expect(out.stdout).toBe("ran orders");
    expect(out.emittedValues).toEqual({ ok: true });

    // Unbound skill is rejected; SSH/DB skill scripts refuse with SSH_SCRIPT / DB_SCRIPT
    await expect(
      provider.invoke(
        "run_skill_script",
        { skill: "cohort", filename: "scripts/cohort.py" },
        execCtx("a2"),
      ),
    ).rejects.toThrow(/Skill not found/i);
    await expect(
      provider.invoke(
        "run_skill_script",
        { skill: "cohort", filename: "scripts/probe.py" },
        execCtx("a1"),
      ),
    ).rejects.toThrow(/SSH_SCRIPT/);
    await expect(
      provider.invoke(
        "run_skill_script",
        { skill: "cohort", filename: "scripts/report.sql" },
        execCtx("a1"),
      ),
    ).rejects.toThrow(/DB_SCRIPT/);
  });
});
