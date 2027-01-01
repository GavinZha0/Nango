import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecurityGateway } from "@nango/kernel";
import { afterEach, describe, expect, it } from "vitest";
import {
  ToolRegistry,
  WorkspaceManager,
  deleteAgentFile,
  deleteSshHostConfig,
  resolveDefaultDataDir,
  resolveDefaultHomeDir,
  resolveDefaultWorkspaceDir,
  saveAgentFile,
  saveSshHostConfig,
} from "../../src/index.js";
import { ClientToolProvider } from "../../src/tools/client-tools.js";

const dirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "nango-space-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("WorkspaceManager (~/Nango/space & ~/Nango/data)", () => {
  it("defaults to ~/Nango/{space,data} and loads agents, teams, skills, mcp, and policies", () => {
    expect(resolveDefaultHomeDir("/tmp/home")).toBe(join("/tmp/home", "Nango"));
    expect(resolveDefaultWorkspaceDir("/tmp/home")).toBe(join("/tmp/home", "Nango", "space"));
    expect(resolveDefaultDataDir("/tmp/home")).toBe(join("/tmp/home", "Nango", "data"));

    const root = makeTemp();
    const wm = new WorkspaceManager(root);

    writeFileSync(
      join(root, "agents", "analyst.md"),
      `---\nname: Data Analyst\nstrategy: react\nallowWrites: false\nallowedTools:\n  - query_db\n---\nYou analyze datasets accurately.\n`,
    );
    writeFileSync(
      join(root, "teams", "core.yaml"),
      `name: Core Team\nmode: supervisor\nleadAgentId: analyst\nmemberAgentIds:\n  - analyst\n`,
    );
    mkdirSync(join(root, "skills", "sql-check", "scripts"), { recursive: true });
    writeFileSync(
      join(root, "skills", "sql-check", "SKILL.md"),
      `---\nname: sql-check\ndescription: Validate SQL queries\nversion: 1.2.0\n---\nAlways check indexes.\n`,
    );
    writeFileSync(join(root, "skills", "sql-check", "scripts", "lint.py"), "print('ok')\n");
    writeFileSync(
      join(root, "config", "mcp.json"),
      JSON.stringify({
        servers: { github: { transport: "stdio", command: "npx", args: ["-y", "mcp-gh"] } },
      }),
    );
    writeFileSync(
      join(root, "config", "policies.yaml"),
      `defaultAllowWrites: false\nrules:\n  - toolPattern: "^drop_"\n    action: deny\n    reason: "Never drop tables"\n`,
    );
    // Malformed agent should be reported in errors without crashing valid assets.
    writeFileSync(join(root, "agents", "broken.md"), `---\nstrategy: invalid_mode\n---\nbad\n`);

    const snap = wm.reload();
    expect(snap.agents.get("analyst")?.systemPrompt).toBe("You analyze datasets accurately.");
    expect(snap.teams.get("core")?.leadAgentId).toBe("analyst");
    expect(snap.skills.get("sql-check")?.files).toEqual(["scripts/lint.py"]);
    expect(snap.mcpServers.get("github")?.command).toBe("npx");
    expect(snap.policies.rules).toHaveLength(1);
    expect(snap.errors).toHaveLength(1);

    const sec = new SecurityGateway();
    wm.syncSecurity(sec);
    expect(
      sec.evaluateToolCall({
        toolName: "drop_users",
        args: {},
        agentId: "other",
        unattended: false,
        workingDir: null,
      }).action,
    ).toBe("deny");

    wm.stop();
  });

  it("preserves approvalMode on save, clears deleted grants, and protects config/agents from writes", () => {
    const root = makeTemp();
    const wm = new WorkspaceManager(root);
    saveAgentFile(root, "auto-agent", {
      name: "Auto Agent",
      group: "Ops",
      strategy: "react",
      allowWrites: true,
      approvalMode: "never",
      toolGroups: ["web-research"],
      toolDiscoveryMode: "smart",
      systemPrompt: "Run autonomously.",
    });
    wm.reload();
    const loaded = wm.getSnapshot().agents.get("auto-agent");
    expect(loaded?.approvalMode).toBe("never");
    expect(loaded?.group).toBe("Ops");
    expect(loaded?.toolGroups).toEqual(["web-research"]);
    expect(loaded?.toolDiscoveryMode).toBe("smart");
    expect(() => deleteAgentFile(root, "supervisor")).toThrow(/supervisor/i);

    const sec = new SecurityGateway();
    wm.syncSecurity(sec);
    expect(
      sec.evaluateToolCall({
        toolName: "write_file",
        args: { path: join(root, "config", "policies.yaml") },
        agentId: "auto-agent",
        unattended: false,
        workingDir: null,
        isWrite: true,
      }).action,
    ).toBe("deny");
    expect(
      sec.evaluateToolCall({
        toolName: "write_file",
        args: { path: join(root, "agents", "auto-agent.md") },
        agentId: "auto-agent",
        unattended: false,
        workingDir: null,
        isWrite: true,
      }).action,
    ).toBe("deny");

    deleteAgentFile(root, "auto-agent");
    wm.reload();
    expect(wm.getSnapshot().agents.has("auto-agent")).toBe(false);
    wm.syncSecurity(sec);
    expect(
      sec.evaluateToolCall({
        toolName: "write_file",
        args: { path: join(root, "notes.md") },
        agentId: "auto-agent",
        unattended: false,
        workingDir: null,
        isWrite: true,
      }).action,
    ).toBe("require_approval");
    wm.stop();
  });

  it("atomically hot-reloads snapshot on file change via watcher", async () => {
    const root = makeTemp();
    const wm = new WorkspaceManager(root);
    wm.startWatching(50);

    try {
      // Allow OS watcher (e.g. macOS FSEvents) a tick to finish registering before writing.
      await new Promise((r) => setTimeout(r, 50));
      const updated = new Promise<void>((resolve) => {
        wm.once("updated", () => resolve());
      });
      writeFileSync(join(root, "agents", "coder.md"), `---\nname: Coder\n---\nWrite clean TS.\n`);
      await updated;
      expect(wm.getSnapshot().agents.get("coder")?.name).toBe("Coder");
    } finally {
      wm.stop();
    }
  });

  it("refuses YAML list writes when the existing file is malformed or has invalid entries", () => {
    const root = makeTemp();
    mkdirSync(join(root, "config"), { recursive: true });
    const sshYaml = join(root, "config", "ssh.yaml");
    const broken = "hosts:\n  - id: ok\n    host: [unclosed\n";
    writeFileSync(sshYaml, broken, "utf8");

    expect(() =>
      saveSshHostConfig(root, "new-host", {
        name: "New",
        host: "10.0.0.1",
        credentialRef: "ops-ssh",
      }),
    ).toThrow(/Failed to parse ssh\.yaml/);
    expect(() => deleteSshHostConfig(root, "ok")).toThrow(/Failed to parse ssh\.yaml/);
    expect(readFileSync(sshYaml, "utf8")).toBe(broken);

    const invalidEntry =
      "hosts:\n  - id: valid\n    name: V\n    host: 10.0.0.2\n    credentialRef: ops-ssh\n  - id: bad\n";
    writeFileSync(sshYaml, invalidEntry, "utf8");
    expect(() =>
      saveSshHostConfig(root, "another", {
        name: "A",
        host: "10.0.0.3",
        credentialRef: "ops-ssh",
      }),
    ).toThrow(/Invalid entry #2 in ssh\.yaml/);
    expect(readFileSync(sshYaml, "utf8")).toBe(invalidEntry);
  });

  it("bypasses allowedTools for client co-edit tools while still honoring deniedTools", async () => {
    const registry = new ToolRegistry();
    const clientProvider = new ClientToolProvider();
    clientProvider.setInvoker(async () => ({ ok: true }));
    registry.register(clientProvider);

    const mounted = await registry.resolveMountedToolNames({
      agentId: "a1",
      allowWrites: false,
      allowedTools: ["read_file"],
    });
    expect(mounted.has("propose_page_edit")).toBe(true);
    expect(mounted.has("discard_page_edit")).toBe(true);

    const denied = await registry.resolveMountedToolNames({
      agentId: "a1",
      allowWrites: false,
      allowedTools: ["read_file"],
      deniedTools: ["propose_page_edit"],
    });
    expect(denied.has("propose_page_edit")).toBe(false);
    expect(denied.has("discard_page_edit")).toBe(true);
  });
});
