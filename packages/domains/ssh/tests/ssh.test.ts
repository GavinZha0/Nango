import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecurityGateway } from "@nango/kernel";
import { DEFAULT_SSH_COMMAND_DENY, type SkillDefinition, type SshHostConfig } from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  SshConnectionPool,
  SshToolProvider,
  composeWireCommand,
  computeHostKeyFingerprint,
  createSshGuards,
  wrapBashScriptForStdin,
} from "../src/index.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SSH policy guards and SshToolProvider", () => {
  it("enforces SSH hard/policy guards in SecurityGateway (read-only auto-allow, mutating approval, deny never bypassed)", () => {
    const host: SshHostConfig = {
      id: "prod-01",
      name: "Prod 01",
      enabled: true,
      host: "10.0.0.10",
      port: 22,
      credentialRef: "ssh-prod",
      knownHostFingerprint: "SHA256:abc123",
      loginShell: true,
      sftpEnabled: false,
      commandAllow: [],
      commandDeny: [...DEFAULT_SSH_COMMAND_DENY],
    };
    const hosts = new Map([[host.id, host]]);
    const security = new SecurityGateway();
    security.setGrant({
      agentId: "ops",
      allowWrites: false,
      approvalMode: "auto",
      sshHosts: ["prod-01"],
    });
    security.setGrant({
      agentId: "auto-ops",
      allowWrites: true,
      approvalMode: "never",
      sshHosts: ["prod-01"],
    });
    for (const guard of createSshGuards({
      getHosts: () => hosts,
      getAgentSshHosts: (id) => (id === "ops" || id === "auto-ops" ? ["prod-01"] : []),
    })) {
      security.registerGuard(guard);
    }

    expect(
      security.evaluateToolCall({
        toolName: "run_ssh_command",
        args: { hostId: "prod-01", command: "df -h && free -m" },
        agentId: "ops",
        unattended: false,
        workingDir: null,
      }).action,
    ).toBe("allow");

    expect(
      security.evaluateToolCall({
        toolName: "run_ssh_command",
        args: { hostId: "prod-01", command: "systemctl restart nginx" },
        agentId: "ops",
        unattended: false,
        workingDir: null,
      }).action,
    ).toBe("require_approval");

    expect(
      security.evaluateToolCall({
        toolName: "run_ssh_command",
        args: { hostId: "prod-01", command: "systemctl restart nginx" },
        agentId: "auto-ops",
        unattended: true,
        workingDir: null,
      }).action,
    ).toBe("allow");
    expect(
      security.evaluateToolCall({
        toolName: "run_ssh_command",
        args: { hostId: "prod-01", command: "rm -rf /" },
        agentId: "auto-ops",
        unattended: true,
        workingDir: null,
      }).action,
    ).toBe("deny");

    expect(
      security.evaluateToolCall({
        toolName: "run_ssh_command",
        args: { hostId: "prod-01", command: "uptime" },
        agentId: "other-agent",
        unattended: false,
        workingDir: null,
      }).action,
    ).toBe("deny");
  });

  it("wraps loginShell/stdin safely and dynamically mounts SFTP and skill-script tools", async () => {
    const root = mkdtempSync(join(tmpdir(), "nango-ssh-"));
    tempDirs.push(root);

    const app01: SshHostConfig = {
      id: "app-01",
      name: "App 01",
      enabled: true,
      host: "10.0.1.5",
      port: 2222,
      credentialRef: "ssh-app",
      knownHostFingerprint: "SHA256:testfp",
      loginShell: true,
      sftpEnabled: true,
      commandAllow: [],
      commandDeny: [...DEFAULT_SSH_COMMAND_DENY],
    };
    const hosts = new Map([[app01.id, app01]]);

    expect(composeWireCommand("echo 'hi'", true)).toBe("bash -lc 'echo '\\''hi'\\'''");
    expect(composeWireCommand("echo hi", false)).toBe("echo hi");
    expect(wrapBashScriptForStdin("\uFEFFecho 1\r\necho 2")).toBe(
      "{\necho 1\necho 2\n} < /dev/null\n",
    );
    expect(computeHostKeyFingerprint(Buffer.from("demo-key"))).toMatch(/^SHA256:[A-Za-z0-9+/]+$/);

    const skill: SkillDefinition = {
      id: "ops-diag",
      name: "Ops Diag",
      description: "",
      version: "1.0.0",
      scriptsOnSsh: ["scripts/check.sh"],
      scriptsOnDb: [],
      body: "",
      dirPath: root,
      files: ["scripts/check.sh"],
    };
    const pool = new SshConnectionPool();
    const provider = new SshToolProvider({
      pool,
      defaultRoot: root,
      getHosts: () => hosts,
      getAgentSshHosts: (id) => (id === "a1" ? ["app-01"] : []),
      getSkills: () => new Map([[skill.id, skill]]),
      getAgentSkills: (id) => (id === "a1" ? ["ops-diag"] : []),
      resolveAuth: () => ({ kind: "password", username: "ops", password: "pw" }),
    });

    const noTools = await provider.listTools({ agentId: "a2", allowWrites: false, sshHosts: [] });
    expect(noTools).toHaveLength(0);

    const execCtx = (agentId: string) => ({
      sessionId: "s1",
      taskId: "t1",
      runId: "r1",
      agentId,
      workingDir: root,
      unattended: false,
      signal: new AbortController().signal,
    });

    await expect(
      provider.invoke("run_ssh_command", { hostId: "app-01", command: "uptime" }, execCtx("a2")),
    ).rejects.toThrow(/not found|disabled/i);

    const restrictedProvider = new SshToolProvider({
      pool,
      defaultRoot: root,
      getHosts: () => hosts,
      getAgentSshHosts: () => ["app-01"],
      getSkills: () => new Map([[skill.id, skill]]),
      getAgentSkills: () => [],
      resolveAuth: () => ({ kind: "password", username: "ops", password: "pw" }),
    });
    await expect(
      restrictedProvider.invoke(
        "run_skill_script_on_ssh",
        { skill: "ops-diag", path: "scripts/check.sh", hostId: "app-01" },
        execCtx("a1"),
      ),
    ).rejects.toThrow(/Skill not found/i);

    const unknownAgentProvider = new SshToolProvider({
      pool,
      defaultRoot: root,
      getHosts: () => hosts,
      getAgentSshHosts: () => ["app-01"],
      getSkills: () => new Map([[skill.id, skill]]),
      getAgentSkills: () => undefined,
      resolveAuth: () => ({ kind: "password", username: "ops", password: "pw" }),
    });
    await expect(
      unknownAgentProvider.invoke(
        "run_skill_script_on_ssh",
        { skill: "ops-diag", path: "scripts/check.sh", hostId: "app-01" },
        execCtx("ghost-agent"),
      ),
    ).rejects.toThrow(/Skill not found/i);

    const allTools = await provider.listTools({
      agentId: "a1",
      allowWrites: false,
      sshHosts: ["app-01"],
      skills: ["ops-diag"],
    });
    expect(allTools.map((t) => t.name).sort()).toEqual([
      "run_skill_script_on_ssh",
      "run_ssh_command",
      "ssh_download_file",
      "ssh_upload_file",
    ]);
    const sshCmdTool = allTools.find((t) => t.name === "run_ssh_command")!;
    expect(sshCmdTool.isWrite).toBe(true);
    expect(sshCmdTool.riskLevel).toBe("high");
    expect(
      "timeoutSeconds" in
        (sshCmdTool.inputSchema as { properties: Record<string, unknown> }).properties,
    ).toBe(false);

    pool.closeAll();
  });
});
