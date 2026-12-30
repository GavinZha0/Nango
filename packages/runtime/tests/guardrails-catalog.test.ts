import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KERNEL_SECURITY_CHECKPOINTS } from "@nango/kernel";
import {
  SECURITY_CHECKPOINTS,
  SECURITY_CHECKPOINT_MAP,
  type SecurityCheckpointId,
} from "@nango/shared";
import { afterEach, describe, expect, it } from "vitest";
import { RUNTIME_SECURITY_CHECKPOINTS, createRuntime } from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-guardrails-catalog-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("guardrails checkpoint catalog (drift test)", () => {
  it("defines 13 unique checkpoints and keeps every guard and non-planned I/C/C* node wired", async () => {
    expect(SECURITY_CHECKPOINTS).toHaveLength(13);
    expect(SECURITY_CHECKPOINT_MAP.size).toBe(13);

    const rootDir = makeTemp();
    const rt = await createRuntime({
      homeDir: rootDir,
      spaceDir: join(rootDir, "space"),
      dataDir: join(rootDir, "data"),
      watchWorkspace: false,
      startTriggers: false,
    });

    try {
      const guards = rt.kernel.security.listGuards();
      const guardIds = new Set(guards.map((g) => g.id));

      // All domain guards are registered automatically through ToolProvider.guards().
      expect(guardIds).toEqual(
        new Set([
          "shell-policy",
          "ssh-hard",
          "ssh-policy",
          "sql-hard",
          "sql-policy",
          "sandbox-hard",
          "memory-poisoning-hard",
          "memory-poisoning",
        ]),
      );

      // 1. Every registered guard must reference a valid catalog checkpoint.
      for (const guard of guards) {
        expect(
          SECURITY_CHECKPOINT_MAP.has(guard.checkpoint),
          `Unknown checkpoint '${guard.checkpoint}' on guard '${guard.id}'`,
        ).toBe(true);
      }

      // 2. Every non-planned I / C / C* node in the catalog must have an implementation.
      const implemented = new Set<SecurityCheckpointId>([
        ...KERNEL_SECURITY_CHECKPOINTS,
        ...RUNTIME_SECURITY_CHECKPOINTS,
        ...guards.map((g) => g.checkpoint),
      ]);

      for (const node of SECURITY_CHECKPOINTS) {
        if (node.planned || node.kind === "P") continue;
        expect(
          implemented.has(node.id),
          `Non-planned ${node.kind} checkpoint '${node.id}' has no declared implementation`,
        ).toBe(true);
      }
    } finally {
      await rt.stop();
    }
  });

  it("keeps runtime/src/guardrails/index.ts free of hardcoded domain tool names", () => {
    const src = readFileSync(join(import.meta.dirname, "../src/guardrails/index.ts"), "utf8");
    for (const toolName of [
      "run_ssh_command",
      "run_cmd",
      "extract_dataset_by_sql",
      "run_code",
      "memory-poisoning",
    ]) {
      expect(src).not.toContain(toolName);
    }
  });

  it("serves GET /api/security/map and GET /api/security/audit with nodeId attribution and member isolation", async () => {
    const rootDir = makeTemp();
    const rt = await createRuntime({
      homeDir: rootDir,
      spaceDir: join(rootDir, "space"),
      dataDir: join(rootDir, "data"),
      watchWorkspace: false,
      startTriggers: false,
    });

    try {
      const { token: adminToken, user: admin } = rt.auth.setup({
        email: "admin@example.com",
        displayName: "Admin",
        password: "AdminPassword123!",
      });
      const memberUser = rt.auth.createUser({
        email: "member@example.com",
        displayName: "Member",
        tempPassword: "TempPassword123!",
        role: "member",
      });
      const { token: tempMemberToken } = rt.auth.login("member@example.com", "TempPassword123!");
      const memberToken = rt.auth.changePassword(
        memberUser.userId,
        "TempPassword123!",
        "MemberPassword123!",
      ).token;
      expect(tempMemberToken).toBeTruthy();

      // Verify SecurityGateway attributes checkpoint + guardId.
      const pathVerdict = rt.kernel.security.evaluateToolCall({
        toolName: "read_file",
        args: { path: join(rootDir, "data", "nango.db") },
        agentId: "assistant",
        unattended: false,
        workingDir: join(rootDir, "space"),
      });
      expect(pathVerdict.action).toBe("deny");
      if (pathVerdict.action === "deny") {
        expect(pathVerdict.checkpoint).toBe("pretool.path");
      }

      // Seed one denied event on admin's session and one approval event on member's session.
      const adminSes = rt.kernel.store.createSession({
        userId: admin.userId,
        activeAgentId: "assistant",
        title: "Admin Session",
      });
      const adminTask = rt.kernel.store.createTask({
        sessionId: adminSes.id,
        agentId: "assistant",
        title: "Admin task",
        goal: "Read blocked path",
      });
      const adminRun = rt.kernel.store.createRun({
        taskId: adminTask.id,
        executorKind: "builtin",
        agentId: "assistant",
      });
      rt.kernel.store.appendRunEvent(adminRun.id, 1, "policy.denied", {
        toolCallId: "tc-admin",
        toolName: "read_file",
        reason: "Blocked data dir",
        nodeId: "pretool.path",
      });

      const memberSes = rt.kernel.store.createSession({
        userId: memberUser.userId,
        activeAgentId: "assistant",
        title: "Member Session",
      });
      const memberTask = rt.kernel.store.createTask({
        sessionId: memberSes.id,
        agentId: "assistant",
        title: "Member task",
        goal: "Run shell command",
      });
      const memberRun = rt.kernel.store.createRun({
        taskId: memberTask.id,
        executorKind: "builtin",
        agentId: "assistant",
      });
      rt.kernel.store.appendRunEvent(memberRun.id, 1, "interaction.requested", {
        interactionId: "int-1",
        kind: "approval",
        title: "Approve tool 'run_cmd'",
        toolName: "run_cmd",
        reason: "Shell command requires confirmation",
        nodeId: "pretool.resource",
        guardId: "shell-policy",
      });

      // Admin sees all 13 nodes and combined 24h hits (1 path + 1 resource).
      const adminMapRes = await rt.gateway.app.request("/api/security/map", {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(adminMapRes.status).toBe(200);
      const adminMap = (await adminMapRes.json()) as {
        nodes: Array<{ id: string; hits24h: number }>;
        totals: { total: number; hits24h: number };
        readOnly: boolean;
      };
      expect(adminMap.readOnly).toBe(false);
      expect(adminMap.totals.total).toBe(13);
      expect(adminMap.totals.hits24h).toBe(2);
      expect(adminMap.nodes.find((n) => n.id === "pretool.path")?.hits24h).toBe(1);
      expect(adminMap.nodes.find((n) => n.id === "pretool.resource")?.hits24h).toBe(1);

      // Member sees readOnly=true and only their own session's hits (1 resource, 0 path).
      const memberMapRes = await rt.gateway.app.request("/api/security/map", {
        headers: { authorization: `Bearer ${memberToken}` },
      });
      expect(memberMapRes.status).toBe(200);
      const memberMap = (await memberMapRes.json()) as {
        nodes: Array<{ id: string; hits24h: number }>;
        totals: { hits24h: number };
        readOnly: boolean;
      };
      expect(memberMap.readOnly).toBe(true);
      expect(memberMap.totals.hits24h).toBe(1);
      expect(memberMap.nodes.find((n) => n.id === "pretool.path")?.hits24h).toBe(0);
      expect(memberMap.nodes.find((n) => n.id === "pretool.resource")?.hits24h).toBe(1);

      // Member requesting audit with admin's userId is still strictly scoped to member's own events.
      const memberAuditRes = await rt.gateway.app.request(
        `/api/security/audit?userId=${encodeURIComponent(admin.userId)}`,
        { headers: { authorization: `Bearer ${memberToken}` } },
      );
      expect(memberAuditRes.status).toBe(200);
      const memberAudit = (await memberAuditRes.json()) as {
        events: Array<{ userId: string; nodeId: string; action: string; ruleOrGuard: string }>;
        readOnly: boolean;
      };
      expect(memberAudit.readOnly).toBe(true);
      expect(memberAudit.events).toHaveLength(1);
      expect(memberAudit.events[0]?.userId).toBe(memberUser.userId);
      expect(memberAudit.events[0]?.nodeId).toBe("pretool.resource");
      expect(memberAudit.events[0]?.action).toBe("require_approval");
      expect(memberAudit.events[0]?.ruleOrGuard).toBe("shell-policy");

      // Admin filtering by nodeId=pretool.path gets only admin's denied event.
      const adminAuditRes = await rt.gateway.app.request(
        "/api/security/audit?nodeId=pretool.path&action=deny",
        { headers: { authorization: `Bearer ${adminToken}` } },
      );
      expect(adminAuditRes.status).toBe(200);
      const adminAudit = (await adminAuditRes.json()) as {
        events: Array<{ userId: string; nodeId: string; action: string }>;
      };
      expect(adminAudit.events).toHaveLength(1);
      expect(adminAudit.events[0]?.userId).toBe(admin.userId);
      expect(adminAudit.events[0]?.nodeId).toBe("pretool.path");
    } finally {
      await rt.stop();
    }
  });
});
