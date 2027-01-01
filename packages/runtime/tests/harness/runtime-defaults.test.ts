import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalFsToolProvider } from "@nango/domain-local-fs";
import { classifyMcpToolWrite, namespaceMcpTool } from "@nango/domain-mcp-hub";
import { AgentDefinitionSchema, CONFIG_DEFAULTS, DEFAULT_MAX_STEPS } from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  CredentialVault,
  ToolRegistry,
  createRuntime,
  resolveDataSourceAuth,
  resolveSandboxApiKey,
  resolveSshAuth,
} from "../../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "nango-p13a-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("P1.3A foundation: config, credentials, session history, ToolRegistry, local-fs & mcp helpers", () => {
  it("wires ToolRegistry + LocalFsToolProvider with path jail, ro extra roots, and structured errors", async () => {
    const root = makeTemp();
    const spaceDir = join(root, "NangoSpace");
    const roDir = join(root, "ReadOnlyDocs");
    mkdirSync(spaceDir, { recursive: true });
    mkdirSync(roDir, { recursive: true });
    writeFileSync(join(roDir, "guide.txt"), "hello ro\n", "utf8");

    const registry = new ToolRegistry();
    registry.register(
      new LocalFsToolProvider({
        defaultRoot: spaceDir,
        getAuthorizedPaths: () => [{ path: roDir, access: "ro", label: "docs" }],
      }),
    );

    const controller = new AbortController();
    const { tools, writeTools } = await registry.buildToolSet(
      { agentId: "worker", allowWrites: true },
      {
        sessionId: "ses_1",
        taskId: "tsk_1",
        runId: "run_1",
        agentId: "worker",
        workingDir: spaceDir,
        unattended: false,
        signal: controller.signal,
      },
    );

    expect(writeTools.has("write_file")).toBe(true);
    expect(writeTools.has("run_cmd")).toBe(true);
    expect(writeTools.has("read_file")).toBe(false);

    const writeExec = (
      tools.write_file as unknown as { execute: (args: unknown) => Promise<unknown> }
    ).execute;
    const readExec = (
      tools.read_file as unknown as { execute: (args: unknown) => Promise<unknown> }
    ).execute;

    // Write & read inside workspace
    const wRes = (await writeExec({ path: "notes.txt", content: "line1\nline2" })) as {
      ok: boolean;
    };
    expect(wRes.ok).toBe(true);
    const rRes = (await readExec({ path: "notes.txt" })) as {
      ok: boolean;
      data: { content: string };
    };
    expect(rRes.ok).toBe(true);
    expect(rRes.data.content).toContain("line2");

    // Read from ro extra root succeeds; write to ro extra root returns structured error (never throws)
    const roRead = (await readExec({ path: join(roDir, "guide.txt") })) as {
      ok: boolean;
      data: { content: string };
    };
    expect(roRead.ok).toBe(true);
    expect(roRead.data.content).toContain("hello ro");
    const roWrite = (await writeExec({ path: join(roDir, "hack.txt"), content: "no" })) as {
      ok: boolean;
      error?: { code?: string; message?: string };
    };
    expect(roWrite.ok).toBe(false);
    expect(roWrite.error?.code).toBe("POLICY_DENIED");
    expect(roWrite.error?.message).toMatch(/read-only/i);

    // Path traversal outside authorized roots is blocked
    const escape = (await readExec({ path: "../../etc/passwd" })) as {
      ok: boolean;
      error?: { code?: string };
    };
    expect(escape.ok).toBe(false);
    expect(escape.error?.code).toBe("POLICY_DENIED");

    // SECURITY: run_cmd must not inherit arbitrary secret env vars from process.env.
    const prevSecret = process.env.NANGO_TEST_SECRET_LEAK;
    process.env.NANGO_TEST_SECRET_LEAK = "should-not-leak";
    try {
      const cmdExec = (tools.run_cmd as unknown as { execute: (args: unknown) => Promise<unknown> })
        .execute;
      const echoCmd =
        process.platform === "win32"
          ? 'Write-Output "VAL=$env:NANGO_TEST_SECRET_LEAK"'
          : "printf 'VAL=%s' \"$NANGO_TEST_SECRET_LEAK\"";
      const out = (await cmdExec({ command: echoCmd })) as {
        ok: boolean;
        data: { exitCode: number; stdout: string };
      };
      expect(out.ok).toBe(true);
      expect(out.data.exitCode).toBe(0);
      expect(out.data.stdout).not.toContain("should-not-leak");
    } finally {
      if (prevSecret === undefined) delete process.env.NANGO_TEST_SECRET_LEAK;
      else process.env.NANGO_TEST_SECRET_LEAK = prevSecret;
    }

    // MCP namespace & risk classification helpers
    expect(namespaceMcpTool("github-prod", "create_issue")).toBe("github-prod_create_issue");
    expect(classifyMcpToolWrite({ readOnlyHint: true }).isWrite).toBe(false);
    expect(classifyMcpToolWrite({ destructiveHint: true })).toEqual({
      isWrite: true,
      riskLevel: "high",
    });

    // I-6: SSH and datasource credential lookups enforce allowedServiceTypes (reject LLM credentials)
    const credDir = makeTemp();
    const vault = new CredentialVault(credDir);
    vault.create({
      name: "llm-only-cred",
      serviceType: "llm",
      authType: "basic_auth",
      provider: "custom",
      payload: { username: "u", password: "p" },
    });
    expect(() => resolveSshAuth(vault, "llm-only-cred")).toThrow(/not allowed/i);
    expect(() => resolveDataSourceAuth(vault, "llm-only-cred")).toThrow(/not allowed/i);
    expect(() => resolveSandboxApiKey(vault, "llm-only-cred")).toThrow(/not allowed/i);
  });

  it("enforces Phase 0 defaults (shell off, DEFAULT_MAX_STEPS=30) and createRuntime lifecycle (P0-2, P0-6, P0-8)", async () => {
    // P0-2: host.shell.enabled defaults to false and omits run_cmd from mounted tools
    expect(CONFIG_DEFAULTS["host.shell.enabled"].defaultValue).toBe(false);
    const dir = makeTemp();
    const reg = new ToolRegistry();
    reg.register(
      new LocalFsToolProvider({
        defaultRoot: dir,
        getShellConfig: () => ({
          enabled: CONFIG_DEFAULTS["host.shell.enabled"].defaultValue,
          timeoutSec: 30,
          defaultShell: "auto",
        }),
      }),
    );
    const defaultBuilt = await reg.buildToolSet(
      { agentId: "coder", allowWrites: true },
      {
        sessionId: "s1",
        userId: "local",
        taskId: "t1",
        runId: "r1",
        agentId: "coder",
        workingDir: dir,
        unattended: false,
        signal: new AbortController().signal,
      },
    );
    expect(defaultBuilt.tools.run_cmd).toBeUndefined();

    // P0-8: Unified DEFAULT_MAX_STEPS = 30
    expect(DEFAULT_MAX_STEPS).toBe(30);
    const parsedAgent = AgentDefinitionSchema.parse({
      id: "a1",
      name: "Agent",
      sourcePath: "agents/a1.md",
    });
    expect(parsedAgent.maxSteps).toBe(30);

    // P0-6: createRuntime starts cleanly and stops in drain-before-provider-close order
    const runtime = createRuntime({
      homeDir: join(dir, "nango-home"),
      port: 0,
      watchWorkspace: false,
      warmUp: false,
    });
    const info = await runtime.start(0);
    expect(info.port).toBeGreaterThan(0);

    const order: string[] = [];
    const origShutdown = runtime.kernel.shutdown.bind(runtime.kernel);
    runtime.kernel.shutdown = async () => {
      order.push("kernel.shutdown");
      await origShutdown();
    };
    const origMcpClose = runtime.mcpHub.closeAll.bind(runtime.mcpHub);
    runtime.mcpHub.closeAll = async () => {
      order.push("mcpHub.closeAll");
      await origMcpClose();
    };
    await runtime.stop();
    expect(order).toEqual(["kernel.shutdown", "mcpHub.closeAll"]);
  });
});
