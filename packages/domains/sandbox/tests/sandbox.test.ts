import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OpenSandboxAdapter,
  SandboxToolProvider,
  createSandboxGuards,
  evaluateJsAssertion,
  extractPythonImports,
  maskSandboxOutput,
  runQuickJsScript,
  scanPythonCode,
  type ISandboxAdapter,
  type OpenSandboxSessionHandle,
} from "../src/index.js";
import { SecurityGateway } from "@nango/kernel";
import type { SkillDefinition } from "@nango/shared";
import { describe, expect, it } from "vitest";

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
    for (const guard of createSandboxGuards()) {
      security.registerGuard(guard);
    }

    // Safe offline Python auto-allows under 'auto'
    expect(
      security.evaluateToolCall({
        toolName: "run_code",
        args: { code: safePy },
        agentId: "analyst",
        unattended: false,
        workingDir: null,
      }).action,
    ).toBe("allow");

    // Dangerous JS bridge is hard-denied even under 'never'
    expect(
      security.evaluateToolCall({
        toolName: "run_code",
        args: { code: "import js\njs.fetch('https://evil.example')" },
        agentId: "auto-analyst",
        unattended: true,
        workingDir: null,
      }).action,
    ).toBe("deny");
  });

  it("masks host paths, adapts run_code schema by mode, and dynamically mounts run_code and run_skill_script", async () => {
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

    // Agent with dataSources automatically gets run_code (with datasets, without WASM-unsupported language/packages)
    const dsTools = await provider.listTools({
      agentId: "a1",
      allowWrites: false,
      allowedTools: ["read_file"],
      dataSources: ["prod_pg"],
      skills: ["cohort"],
    });
    expect(dsTools.map((t) => t.name).sort()).toEqual(["run_code", "run_skill_script"]);
    const wasmProps = (dsTools[0]!.inputSchema as { properties: Record<string, unknown> })
      .properties;
    expect("datasets" in wasmProps).toBe(true);
    expect("language" in wasmProps).toBe(false);
    expect("packages" in wasmProps).toBe(false);

    // Agent without dataSources omits datasets from run_code schema
    const plainTools = await provider.listTools({
      agentId: "a2",
      allowWrites: false,
      allowedTools: ["run_code"],
    });
    const plainProps = (plainTools[0]!.inputSchema as { properties: Record<string, unknown> })
      .properties;
    expect("datasets" in plainProps).toBe(false);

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
      "run_code",
      { code: "print(1)", datasets: ["orders"] },
      execCtx("a1"),
    )) as { stdout: string; emittedValues?: Record<string, unknown> };
    expect(out.stdout).toBe("ran orders");
    expect(out.emittedValues).toEqual({ ok: true });

    // Unbound skill is rejected; SSH/DB skill scripts refuse with SSH_SCRIPT / DB_SCRIPT
    await expect(
      provider.invoke(
        "run_skill_script",
        { skill: "cohort", path: "scripts/cohort.py" },
        execCtx("a2"),
      ),
    ).rejects.toThrow(/Skill not found/i);
    await expect(
      provider.invoke(
        "run_skill_script",
        { skill: "cohort", path: "scripts/probe.py" },
        execCtx("a1"),
      ),
    ).rejects.toThrow(/SSH_SCRIPT/);
    await expect(
      provider.invoke(
        "run_skill_script",
        { skill: "cohort", path: "scripts/report.sql" },
        execCtx("a1"),
      ),
    ).rejects.toThrow(/DB_SCRIPT/);
  });

  it("runs OpenSandboxAdapter with per-session reuse, Python & JS contexts, dynamic pip install, and dataset upload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nango-opensbx-"));
    try {
      const dataDir = join(dir, "data");
      const spaceDir = join(dir, "space");
      const slotDir = join(dataDir, "cache", "datasource", "slots", "alice", "orders");
      mkdirSync(slotDir, { recursive: true });
      writeFileSync(join(slotDir, "part-001.parquet"), Buffer.from("PAR1mock"));
      writeFileSync(join(slotDir, "meta.json"), JSON.stringify({ queryHash: "h1" }));

      let createdCount = 0;
      const pipCalls: string[] = [];
      const uploadedPaths: string[] = [];
      const killedIds: string[] = [];
      const contextsCreated: string[] = [];

      const adapter = new OpenSandboxAdapter({
        dataDir,
        spaceDir,
        getServerUrl: () => "http://127.0.0.1:8080",
        getImage: () => "opensandbox/code-interpreter:latest",
        createSessionHandle: async () => {
          const id = `sbx_${++createdCount}`;
          const handle: OpenSandboxSessionHandle = {
            id,
            createContext: async (lang) => {
              contextsCreated.push(`${id}:${lang}`);
              return { id: `ctx_${id}_${lang}`, language: lang };
            },
            runCode: async (code, { context }) => {
              if (code === "import sys; sys.executable") {
                return {
                  logs: { stdout: [], stderr: [] },
                  result: [{ text: "'/opt/python/3.14/bin/python'", timestamp: 1 }],
                  exitCode: 0,
                };
              }
              if (code.includes("_nango_json.dumps")) {
                return {
                  logs: { stdout: [], stderr: [] },
                  result: [
                    {
                      text: `'{"emitted":{"lang":"${context.language}","ok":true},"outputs":[{"kind":"image","title":"Plot","mimeType":"image/png","base64":"iVBORw0KGgo="}]}'`,
                      timestamp: 1,
                    },
                  ],
                  exitCode: 0,
                };
              }
              if (code.includes("JSON.stringify(globalThis.__nango_emitted")) {
                return {
                  logs: { stdout: [], stderr: [] },
                  result: [{ text: `'{"lang":"${context.language}","ok":true}'`, timestamp: 1 }],
                  exitCode: 0,
                };
              }
              return {
                logs: {
                  stdout: [{ text: `[${context.language}] ran\n`, timestamp: 1 }],
                  stderr: [],
                },
                result: [],
                exitCode: 0,
              };
            },
            runCommand: async (cmd) => {
              if (cmd.includes("pip install")) pipCalls.push(cmd);
              return { stdout: "", stderr: "", exitCode: 0 };
            },
            writeFiles: async (entries) => {
              for (const e of entries) uploadedPaths.push(e.path);
            },
            renew: async () => {},
            kill: async () => {
              killedIds.push(id);
            },
            close: async () => {},
          };
          return handle;
        },
      });

      const pyRes = await adapter.run({
        code: "print('hi')",
        language: "python",
        packages: ["pandas", "openpyxl"],
        datasets: ["orders"],
        sessionId: "ses_1",
        userId: "alice",
      });
      expect(pyRes.exitCode).toBe(0);
      expect(pyRes.stdout).toContain("[python] ran");
      expect(pyRes.emittedValues).toEqual({ lang: "python", ok: true });
      expect(pyRes.rawOutputs).toEqual([
        { kind: "image", title: "Plot", mimeType: "image/png", base64: "iVBORw0KGgo=" },
      ]);
      expect(createdCount).toBe(1);
      expect(pipCalls).toHaveLength(1);
      expect(pipCalls[0]).toContain(
        "uv pip install --python '/opt/python/3.14/bin/python' --break-system-packages -q 'pandas' 'openpyxl'",
      );
      expect(uploadedPaths).toContain("/work/tmp/data/orders/part-001.parquet");

      const jsRes = await adapter.run({
        code: "console.log(1 + 1)",
        language: "javascript",
        packages: ["pandas"],
        datasets: ["orders"],
        sessionId: "ses_1",
        userId: "alice",
      });
      expect(jsRes.exitCode).toBe(0);
      expect(jsRes.stdout).toContain("[javascript] ran");
      expect(jsRes.emittedValues).toEqual({ lang: "javascript", ok: true });
      expect(createdCount).toBe(1);
      expect(contextsCreated).toEqual(["sbx_1:python", "sbx_1:javascript"]);
      expect(pipCalls).toHaveLength(1);

      // Same user in a new chat session reuses container & installed packages, but gets a fresh context
      await adapter.run({
        code: "print('new chat')",
        language: "python",
        packages: ["pandas"],
        sessionId: "ses_1b",
        userId: "alice",
      });
      expect(createdCount).toBe(1);
      expect(pipCalls).toHaveLength(1);
      expect(contextsCreated).toEqual(["sbx_1:python", "sbx_1:javascript", "sbx_1:python"]);

      await adapter.run({
        code: "print(2)",
        language: "python",
        sessionId: "ses_2",
        userId: "bob",
      });
      expect(createdCount).toBe(2);
      expect(adapter.getStatus().activeSessions).toBe(2);

      await adapter.closeAll();
      expect(killedIds).toEqual(["sbx_1", "sbx_2"]);
      expect(adapter.getStatus().activeSessions).toBe(0);
      expect(existsSync(slotDir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
