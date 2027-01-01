import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BlobStore,
  InboxManager,
  KernelStore,
  SecurityGateway,
  createPrimitives,
  openKernelDb,
} from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-sec-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("SecurityGateway, PathJail, and approval inheritance", () => {
  it("enforces path jail and forces approval for unattended writes even with allow rule", () => {
    const winSemantics = {
      pathOps: win32,
      caseInsensitive: true,
      homeDir: "C:\\Users\\tester",
      exists: () => false,
    };
    const posixSemantics = {
      pathOps: posix,
      caseInsensitive: false,
      homeDir: "/home/tester",
      exists: () => false,
    };

    const sec = new SecurityGateway(winSemantics);
    sec.setGrant({
      agentId: "worker",
      allowedTools: ["read_file", "write_file"],
      allowWrites: false,
    });
    sec.addRule({ toolPattern: /^write_/, action: "allow", reason: "broad allow rule" });

    expect(
      sec.evaluateToolCall({
        toolName: "delete_all",
        args: {},
        agentId: "worker",
        unattended: false,
        workingDir: null,
      }).action,
    ).toBe("deny");

    expect(
      sec.evaluateToolCall({
        toolName: "read_file",
        args: { path: "../../etc/passwd" },
        agentId: "worker",
        unattended: false,
        workingDir: "D:\\workspace\\repo",
      }).action,
    ).toBe("deny");

    // SECURITY: broad allow rule must NEVER bypass unattended write approval in 'auto' mode.
    expect(
      sec.evaluateToolCall({
        toolName: "write_file",
        args: { path: "notes.md" },
        agentId: "worker",
        unattended: true,
        workingDir: "D:\\workspace\\repo",
        isWrite: true,
      }).action,
    ).toBe("require_approval");

    // SECURITY: deny rule always beats an earlier broad allow rule.
    sec.addRule({ toolPattern: /^write_file$/, action: "deny", reason: "blocked by policy" });
    expect(
      sec.evaluateToolCall({
        toolName: "write_file",
        args: { path: "notes.md" },
        agentId: "worker",
        unattended: false,
        workingDir: "D:\\workspace\\repo",
        isWrite: true,
      }).action,
    ).toBe("deny");

    // Authorized directories (ro vs rw) and 2-tier approvalMode ('never' skips HITL, never Layer 1).
    const autoSec = new SecurityGateway(winSemantics);
    autoSec.setAuthorizedPaths([
      { path: "D:\\shared\\readonly", access: "ro" },
      { path: "D:\\shared\\output", access: "rw" },
    ]);
    autoSec.setGrant({
      agentId: "autonomous",
      allowWrites: true,
      approvalMode: "never",
    });

    // 'never' allows unattended writes inside authorized rw dir without HITL prompt.
    expect(
      autoSec.evaluateToolCall({
        toolName: "write_file",
        args: { path: "D:\\shared\\output\\report.md" },
        agentId: "autonomous",
        unattended: true,
        workingDir: "D:\\workspace\\repo",
        isWrite: true,
      }).action,
    ).toBe("allow");

    // Layer 1 path jail STILL blocks writes to read-only authorized dir even under approvalMode: 'never'.
    expect(
      autoSec.evaluateToolCall({
        toolName: "write_file",
        args: { path: "D:\\shared\\readonly\\secret.md" },
        agentId: "autonomous",
        unattended: true,
        workingDir: "D:\\workspace\\repo",
        isWrite: true,
      }).action,
    ).toBe("deny");

    // P0-9 + D7: Most specific root wins, ro beats rw on overlap, and defaultRoot (space) stays allowed.
    const posixSec = new SecurityGateway(posixSemantics);
    posixSec.setDefaultRoot("/home/tester/Nango/space");
    posixSec.setAuthorizedPaths([
      { path: "/work/repo/readonly", access: "ro" },
      { path: "/work/repo/same", access: "ro" },
      { path: "/work/repo/same", access: "rw" },
    ]);
    posixSec.setGrant({ agentId: "auto", allowWrites: true, approvalMode: "never" });

    // Nested ro inside rw workingDir denies writes.
    expect(
      posixSec.evaluateToolCall({
        toolName: "write_file",
        args: { path: "/work/repo/readonly/file.txt" },
        agentId: "auto",
        unattended: false,
        workingDir: "/work/repo",
        isWrite: true,
      }).action,
    ).toBe("deny");

    // Equal-specificity ro + rw denies writes.
    expect(
      posixSec.evaluateToolCall({
        toolName: "write_file",
        args: { path: "/work/repo/same/file.txt" },
        agentId: "auto",
        unattended: false,
        workingDir: "/work/repo",
        isWrite: true,
      }).action,
    ).toBe("deny");

    // defaultRoot (~/Nango/space) remains accessible even when workingDir and authorizedPaths are set (D7).
    expect(
      posixSec.evaluateToolCall({
        toolName: "read_file",
        args: { path: "/home/tester/Nango/space/skills/demo/SKILL.md" },
        agentId: "auto",
        unattended: false,
        workingDir: "/work/repo",
        isWrite: false,
      }).action,
    ).toBe("allow");

    // I-2: Expanded blockedPaths (~/.kube, ~/.docker, ~/.netrc) and critical-path deletes are hard-denied.
    expect(
      posixSec.evaluateToolCall({
        toolName: "read_file",
        args: { path: "~/.kube/config" },
        agentId: "auto",
        unattended: false,
        workingDir: "/home/tester",
      }).action,
    ).toBe("deny");
    expect(
      posixSec.evaluateToolCall({
        toolName: "delete_file",
        args: { path: "/work/repo" },
        agentId: "auto",
        unattended: false,
        workingDir: "/work/repo",
        isWrite: true,
      }).action,
    ).toBe("deny");
    expect(
      posixSec.evaluateToolCall({
        toolName: "run_cmd",
        args: { command: "rm -rf ~" },
        agentId: "auto",
        unattended: false,
        workingDir: "/work/repo",
        isWrite: true,
      }).action,
    ).toBe("deny");

    // I-3 (D2/D3/Q-1): Two-level risk + task-bound chat override honoring policies.yaml require_approval.
    const riskSec = new SecurityGateway(posixSemantics);
    riskSec.setGrant({ agentId: "editor", allowWrites: true, approvalMode: "auto" });
    riskSec.addRule({
      toolPattern: /^deploy_prod$/,
      action: "require_approval",
      reason: "Operator policy requires approval for prod deploy",
    });

    // Under auto: high-risk call requires approval even when attended + allowWrites: true.
    expect(
      riskSec.evaluateToolCall({
        toolName: "delete_order",
        args: {},
        agentId: "editor",
        unattended: false,
        workingDir: null,
        isWrite: true,
        riskLevel: "high",
      }).action,
    ).toBe("require_approval");

    // Under auto: low-risk write is allowed when attended + allowWrites: true, but suspended when unattended.
    expect(
      riskSec.evaluateToolCall({
        toolName: "write_file",
        args: {},
        agentId: "editor",
        unattended: false,
        workingDir: null,
        isWrite: true,
        riskLevel: "low",
      }).action,
    ).toBe("allow");
    expect(
      riskSec.evaluateToolCall({
        toolName: "write_file",
        args: {},
        agentId: "editor",
        unattended: true,
        workingDir: null,
        isWrite: true,
        riskLevel: "low",
      }).action,
    ).toBe("require_approval");

    // Chat override 'never' allows high-risk write, but still honors policies.yaml require_approval (Q-1).
    expect(
      riskSec.evaluateToolCall({
        toolName: "delete_order",
        args: {},
        agentId: "editor",
        unattended: false,
        workingDir: null,
        isWrite: true,
        riskLevel: "high",
        approvalMode: "never",
        approvalModeSource: "chat_override",
      }).action,
    ).toBe("allow");
    expect(
      riskSec.evaluateToolCall({
        toolName: "deploy_prod",
        args: {},
        agentId: "editor",
        unattended: false,
        workingDir: null,
        isWrite: true,
        riskLevel: "high",
        approvalMode: "never",
        approvalModeSource: "chat_override",
      }).action,
    ).toBe("require_approval");

    // SECURITY: Unregistered agent fails closed for writes under defaultAllowWrites: false.
    const defaultSec = new SecurityGateway(winSemantics);
    expect(
      defaultSec.evaluateToolCall({
        toolName: "write_file",
        args: { path: "note.md" },
        agentId: "unregistered-supervisor",
        unattended: false,
        workingDir: null,
        isWrite: true,
      }).action,
    ).toBe("require_approval");

    // SECURITY: replaceGrants drops deleted agent grants.
    defaultSec.setGrant({ agentId: "temp", allowWrites: true, approvalMode: "never" });
    defaultSec.replaceGrants([]);
    expect(
      defaultSec.evaluateToolCall({
        toolName: "write_file",
        args: { path: "note.md" },
        agentId: "temp",
        unattended: false,
        workingDir: null,
        isWrite: true,
      }).action,
    ).toBe("require_approval");

    // SECURITY: blockedPaths, writeProtectedPaths, and run_cmd sensitive paths stay denied even under 'never' and workingDir: null.
    defaultSec.setGrant({ agentId: "auto", allowWrites: true, approvalMode: "never" });
    defaultSec.setWriteProtectedPaths(["D:\\NangoSpace\\config", "D:\\NangoSpace\\agents"]);
    expect(
      defaultSec.evaluateToolCall({
        toolName: "read_file",
        args: { path: "~/.nango/.master.key" },
        agentId: "auto",
        unattended: false,
        workingDir: null,
      }).action,
    ).toBe("deny");
    expect(
      defaultSec.evaluateToolCall({
        toolName: "write_file",
        args: { path: "D:\\NangoSpace\\config\\policies.yaml" },
        agentId: "auto",
        unattended: false,
        workingDir: null,
        isWrite: true,
      }).action,
    ).toBe("deny");
    expect(
      defaultSec.evaluateToolCall({
        toolName: "run_cmd",
        args: { command: "cat ~/.ssh/id_rsa" },
        agentId: "auto",
        unattended: false,
        workingDir: null,
        isWrite: true,
      }).action,
    ).toBe("deny");

    // SECURITY: Explicit deny policy rule blocks run_cmd even under approvalMode: 'never'.
    defaultSec.addRule({ toolPattern: /^run_cmd$/, action: "deny", reason: "Disabled by policy" });
    expect(
      defaultSec.evaluateToolCall({
        toolName: "run_cmd",
        args: { command: "echo hello" },
        agentId: "auto",
        unattended: false,
        workingDir: null,
        isWrite: true,
      }).action,
    ).toBe("deny");
  });

  it("inherits approvalMode only from chat_override/inherited sources, never parent agent config (P1-1)", async () => {
    const dir = makeTemp();
    const db = openKernelDb(join(dir, "nango.db"));
    const store = new KernelStore(db, new BlobStore(join(dir, "blobs")));
    const inbox = new InboxManager(store);
    const sec = new SecurityGateway({
      pathOps: posix,
      caseInsensitive: false,
      homeDir: "/home/tester",
      exists: () => false,
    });
    sec.setGrant({ agentId: "parent_never", allowWrites: true, approvalMode: "never" });
    sec.setGrant({ agentId: "child_auto", allowWrites: false, approvalMode: "auto" });
    sec.setGrant({ agentId: "parent_auto", allowWrites: false, approvalMode: "auto" });
    sec.setGrant({ agentId: "child_never", allowWrites: true, approvalMode: "never" });

    // Case 1: Parent agent 'never' (source=agent), child agent 'auto' -> child must NOT inherit 'never'.
    const ses1 = store.createSession({ userId: "alice", activeAgentId: "parent_never" });
    const p1 = store.createTask({
      sessionId: ses1.id,
      agentId: "parent_never",
      title: "P1",
      goal: "g",
      unattended: false,
      approvalMode: "never",
      approvalModeSource: "agent",
      status: "running",
    });
    const r1 = store.createRun({ taskId: p1.id, executorKind: "builtin", agentId: "parent_never" });
    const prim1 = createPrimitives({
      store,
      inbox,
      sessionId: ses1.id,
      taskId: p1.id,
      runId: r1.id,
      stepNo: () => 1,
      scheduleTask: () => {},
    });
    const c1 = await prim1.spawn({
      title: "C1",
      goal: "write",
      agentId: "child_auto",
      unattended: false,
    });
    expect(c1.approvalMode).toBeNull();
    expect(c1.approvalModeSource).toBeNull();
    expect(
      sec.evaluateToolCall({
        toolName: "write_file",
        args: { path: "a.txt" },
        agentId: "child_auto",
        unattended: c1.unattended,
        workingDir: "/work/repo",
        isWrite: true,
        approvalMode: c1.approvalMode ?? undefined,
        approvalModeSource: c1.approvalModeSource ?? undefined,
      }).action,
    ).toBe("require_approval");

    // Case 2: Parent agent 'auto' (source=agent), child agent 'never' -> child runs directly with its own 'never'.
    const ses2 = store.createSession({ userId: "alice", activeAgentId: "parent_auto" });
    const p2 = store.createTask({
      sessionId: ses2.id,
      agentId: "parent_auto",
      title: "P2",
      goal: "g",
      unattended: false,
      approvalMode: "auto",
      approvalModeSource: "agent",
      status: "running",
    });
    const r2 = store.createRun({ taskId: p2.id, executorKind: "builtin", agentId: "parent_auto" });
    const prim2 = createPrimitives({
      store,
      inbox,
      sessionId: ses2.id,
      taskId: p2.id,
      runId: r2.id,
      stepNo: () => 1,
      scheduleTask: () => {},
    });
    const c2 = await prim2.spawn({
      title: "C2",
      goal: "write",
      agentId: "child_never",
      unattended: false,
    });
    expect(c2.approvalMode).toBeNull();
    expect(c2.approvalModeSource).toBeNull();
    expect(
      sec.evaluateToolCall({
        toolName: "write_file",
        args: { path: "b.txt" },
        agentId: "child_never",
        unattended: c2.unattended,
        workingDir: "/work/repo",
        isWrite: true,
        approvalMode: c2.approvalMode ?? undefined,
        approvalModeSource: c2.approvalModeSource ?? undefined,
      }).action,
    ).toBe("allow");

    // Case 3: Multi-hop chat_override propagates through sync children as 'inherited', never to background children.
    const ses3 = store.createSession({ userId: "alice", activeAgentId: "parent_auto" });
    const root = store.createTask({
      sessionId: ses3.id,
      agentId: "parent_auto",
      title: "Root",
      goal: "g",
      unattended: false,
      approvalMode: "never",
      approvalModeSource: "chat_override",
      status: "running",
    });
    const rRoot = store.createRun({
      taskId: root.id,
      executorKind: "builtin",
      agentId: "parent_auto",
    });
    const primRoot = createPrimitives({
      store,
      inbox,
      sessionId: ses3.id,
      taskId: root.id,
      runId: rRoot.id,
      stepNo: () => 1,
      scheduleTask: () => {},
    });
    const hop1 = await primRoot.spawn({
      title: "Hop 1",
      goal: "g",
      agentId: "child_auto",
      unattended: false,
    });
    expect(hop1.approvalMode).toBe("never");
    expect(hop1.approvalModeSource).toBe("inherited");

    const bgChild = await primRoot.spawn({
      title: "Bg",
      goal: "g",
      agentId: "child_auto",
      unattended: true,
    });
    expect(bgChild.approvalMode).toBeNull();
    expect(bgChild.approvalModeSource).toBeNull();

    const rHop1 = store.createRun({
      taskId: hop1.id,
      executorKind: "builtin",
      agentId: "child_auto",
    });
    const primHop1 = createPrimitives({
      store,
      inbox,
      sessionId: hop1.sessionId,
      taskId: hop1.id,
      runId: rHop1.id,
      stepNo: () => 1,
      scheduleTask: () => {},
    });
    const hop2 = await primHop1.spawn({
      title: "Hop 2",
      goal: "g",
      agentId: "child_auto",
      unattended: false,
    });
    expect(hop2.approvalMode).toBe("never");
    expect(hop2.approvalModeSource).toBe("inherited");

    db.close();
  });
});
