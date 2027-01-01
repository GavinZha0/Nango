import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BlobStore,
  DataDirLock,
  InboxManager,
  KernelStore,
  NangoKernel,
  SecurityGateway,
  createPrimitives,
  openKernelDb,
  readDaemonOwnerInfo,
} from "../src/index.js";

const dirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "nango-prim-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("7 primitives & SecurityGateway", () => {
  it("supports handoff, updatePlan, spawn, send, join, waitFor, and ask", async () => {
    const dir = makeTemp();
    const db = openKernelDb(join(dir, "nango.db"));
    const store = new KernelStore(db, new BlobStore(join(dir, "blobs")));
    const inbox = new InboxManager(store);

    const ses = store.createSession({ userId: "alice", activeAgentId: "router" });
    const task = store.createTask({
      sessionId: ses.id,
      title: "Main",
      goal: "g",
      status: "running",
      unattended: true,
    });
    const run = store.createRun({ taskId: task.id, executorKind: "builtin", agentId: "router" });
    const scheduled: string[] = [];

    const prim = createPrimitives({
      store,
      inbox,
      sessionId: ses.id,
      taskId: task.id,
      runId: run.id,
      stepNo: () => 1,
      scheduleTask: (id) => scheduled.push(id),
    });

    // handoff mutates session.activeAgentId at runtime
    const ho = await prim.handoff("analyst", "Routing to data analyst");
    expect(ho).toEqual({ fromAgentId: "router", toAgentId: "analyst" });
    expect(store.getSessionOrThrow(ses.id).activeAgentId).toBe("analyst");

    // updatePlan
    await prim.updatePlan([{ id: "p1", title: "Step 1", status: "pending" }]);
    expect(store.getTaskOrThrow(task.id).plan).toHaveLength(1);

    // spawnBatch creates internal child sessions (never polluting chat list) & persists agentId/input
    const batch = await prim.spawnBatch([
      {
        title: "Batch 1",
        goal: "g1",
        agentId: "analyst",
        executorKind: "workflow",
        input: { quarter: "Q4" },
        joinGroupId: "grp_batch",
        deliveryMode: "join_all",
      },
      {
        title: "Batch 2",
        goal: "g2",
        joinGroupId: "grp_batch",
        deliveryMode: "join_all",
      },
    ]);
    expect(batch).toHaveLength(2);
    expect(batch[0]!.agentId).toBe("analyst");
    expect(batch[0]!.executorKind).toBe("workflow");
    expect(batch[0]!.input).toEqual({ quarter: "Q4" });
    expect(store.getSessionOrThrow(batch[0]!.sessionId).userId).toBe("alice");
    expect(store.listSessions(50, { kind: "chat" }).map((s) => s.id)).toEqual([ses.id]);

    // K-8: notify children also run in their own internal session (never blocking parent lane or polluting chat list)
    const notifyChild = await prim.spawn({
      title: "Background notify",
      goal: "run in background",
      deliveryMode: "notify",
    });
    expect(notifyChild.sessionId).not.toBe(ses.id);
    expect(notifyChild.parentTaskId).toBe(task.id);
    expect(store.getSessionOrThrow(notifyChild.sessionId).kind).toBe("internal");
    expect(store.listSessions(50, { kind: "chat" }).map((s) => s.id)).toEqual([ses.id]);

    // spawn + join
    const child = await prim.spawn({
      title: "Sub",
      goal: "do sub",
      joinGroupId: "grp1",
      deliveryMode: "join_all",
    });
    expect(scheduled).toContain(child.id);
    expect((await prim.join("grp1")).completed).toBe(false);

    // send
    await prim.send(child.id, "focus on Q4");
    expect(store.listInbox({ sessionId: child.sessionId, status: "unread" })).toHaveLength(1);

    // waitFor marks both task and run sleeping, and respects meta.groupId
    await prim.waitFor({ eventTypes: ["join_group.completed"], meta: { joinGroupId: "grp1" } });
    expect(store.getTaskOrThrow(task.id).status).toBe("sleeping");
    expect(store.getRunOrThrow(run.id).status).toBe("sleeping");

    // Non-matching groupId must NOT wake task; matching groupId wakes it
    const wrongWake = inbox.enqueue({
      sessionId: ses.id,
      source: "task_result",
      eventType: "join_group.completed",
      dedupeKey: "wrong_grp",
      payload: { joinGroupId: "grp_other" },
    });
    expect(wrongWake.wokenTasks).toHaveLength(0);
    expect(store.getTaskOrThrow(task.id).status).toBe("sleeping");

    // Event-arrived-before-waitFor race: waitFor immediately requeues instead of sleeping forever
    inbox.enqueue({
      sessionId: ses.id,
      source: "task_result",
      eventType: "join_group.completed",
      dedupeKey: "arrived_early",
      payload: { joinGroupId: "grp_fast" },
    });
    const fastRun = store.createRun({
      taskId: task.id,
      executorKind: "builtin",
      agentId: "analyst",
    });
    const fastPrim = createPrimitives({
      store,
      inbox,
      sessionId: ses.id,
      taskId: task.id,
      runId: fastRun.id,
      stepNo: () => 2,
      scheduleTask: (id) => scheduled.push(id),
    });
    await fastPrim.waitFor({
      eventTypes: ["join_group.completed"],
      meta: { joinGroupId: "grp_fast" },
    });
    expect(store.getTaskOrThrow(task.id).status).toBe("queued");
    expect(store.getRunOrThrow(fastRun.id).status).toBe("sleeping");

    // ask suspends run and emits outbox notification
    const { interactionId } = await prim.ask({
      kind: "plan_confirm",
      title: "OK?",
      payload: { steps: 1 },
    });
    expect(store.getInteractionOrThrow(interactionId).status).toBe("pending");
    expect(store.getTaskOrThrow(task.id).status).toBe("waiting_interaction");
    expect(store.notifications.listOutbox(task.id)).toHaveLength(1);

    db.close();
  });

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

  it("persists external executor events, usage, outcomeSummary, and session externalRef", async () => {
    const dir = makeTemp();
    const kernel = new NangoKernel({
      dataDir: dir,
      resolveExecutorKind: (agentId) => (agentId.startsWith("ext:ep:") ? "a2a" : null),
    });

    kernel.registerExecutor({
      kind: "a2a",
      async *start(ctx) {
        const make = (type: string, payload: unknown, seq: number) =>
          ({
            type,
            runId: ctx.run.id,
            taskId: ctx.task.id,
            sessionId: ctx.sessionId,
            userId: ctx.userId,
            stepNo: 1,
            seq,
            timestamp: new Date().toISOString(),
            payload,
          }) as never;
        ctx.setExternalRef?.({
          kind: "a2a",
          remoteTaskId: "rt_1",
          endpoint: "http://127.0.0.1:7777/rpc",
          contextId: "ctx_remote_1",
        });
        yield make("text.delta", { delta: "Hi!" }, 1);
        yield make("tool.call", { toolCallId: "tc_1", toolName: "search", args: { q: "x" } }, 2);
        yield make("tool.result", { toolCallId: "tc_1", toolName: "search", result: "ok" }, 3);
        yield make("text.message", { role: "assistant", text: "Hi!" }, 4);
        yield make(
          "run.finished",
          {
            status: "completed",
            summary: "Hi!",
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
          5,
        );
      },
      async cancel() {},
    });

    kernel.boot();
    const session = kernel.createSession({ activeAgentId: "ext:ep:bot" });
    const task = kernel.submitTask({ sessionId: session.id, title: "Greet", goal: "Hello" });
    await kernel.waitForIdle();

    const finishedTask = kernel.store.getTaskOrThrow(task.id);
    expect(finishedTask.status).toBe("completed");
    expect(finishedTask.outcomeSummary).toBe("Hi!");

    const events = kernel.store.listSessionEvents(session.id);
    expect(events.map((e) => e.eventType)).toEqual([
      "text.message",
      "tool.call",
      "tool.result",
      "text.message",
      "run.finished",
    ]);
    expect((events[0]!.payload as { role: string; text: string }).role).toBe("user");
    expect(kernel.store.listRuns({ taskId: task.id })[0]?.usage?.totalTokens).toBe(15);
    expect(kernel.store.getLastSessionExternalRef(session.id, "ext:ep:bot")?.contextId).toBe(
      "ctx_remote_1",
    );

    await kernel.shutdown();
  });

  it("keeps tx() atomic after a failed BEGIN and rejects async tx callbacks (P0-1)", () => {
    const dir = makeTemp();
    const db = openKernelDb(join(dir, "nango.db"));
    const store = new KernelStore(db, new BlobStore(join(dir, "blobs")));

    const origExec = db.sqlite.exec.bind(db.sqlite);
    let failOnce = true;
    db.sqlite.exec = ((sql: string) => {
      if (failOnce && sql.startsWith("BEGIN")) {
        failOnce = false;
        throw new Error("SQLITE_BUSY");
      }
      return origExec(sql);
    }) as typeof db.sqlite.exec;

    expect(() =>
      db.tx(() => {
        store.createSession({ userId: "alice", activeAgentId: "worker" });
      }),
    ).toThrow(/SQLITE_BUSY/);

    // Subsequent throwing transaction must still roll back and leave zero rows.
    expect(() =>
      db.tx(() => {
        store.createSession({ userId: "alice", activeAgentId: "worker" });
        throw new Error("boom");
      }),
    ).toThrow(/boom/);
    expect(store.listSessions()).toHaveLength(0);

    // Async callbacks must be rejected synchronously.
    expect(() => db.tx(async () => "nope")).toThrow(/synchronous/i);

    db.close();
  });

  it("enforces single-instance dataDir ownership via DataDirLock (K-1)", async () => {
    const dir = makeTemp();
    const k1 = new NangoKernel({ dataDir: dir });
    k1.setDaemonPort(9310);
    const ses = k1.createSession({ activeAgentId: "worker" });
    k1.store.createTask({
      sessionId: ses.id,
      title: "Active",
      goal: "Stay running",
      status: "running",
    });

    expect(readDaemonOwnerInfo(dir)).toMatchObject({ pid: process.pid, port: 9310 });

    // Second kernel on same dataDir must fail fast without modifying any row.
    expect(() => new NangoKernel({ dataDir: dir })).toThrow(/already owned.*port=9310/);
    expect(() => DataDirLock.acquire(dir)).toThrow(/already owned/);
    expect(k1.store.listTasks({ sessionId: ses.id })[0]?.status).toBe("running");

    await k1.shutdown();
    expect(readDaemonOwnerInfo(dir)).toBeNull();

    // After clean release, a new kernel acquires ownership cleanly.
    const k2 = new NangoKernel({ dataDir: dir });
    expect(readDaemonOwnerInfo(dir)?.pid).toBe(process.pid);
    await k2.shutdown();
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

  it("commits spawnBatch children and plan step bindings atomically (P1-2)", async () => {
    const dir = makeTemp();
    const db = openKernelDb(join(dir, "nango.db"));
    const store = new KernelStore(db, new BlobStore(join(dir, "blobs")));
    const inbox = new InboxManager(store);

    const ses = store.createSession({ userId: "alice", activeAgentId: "planner" });
    const initialPlan = [
      { id: "s1", title: "Step 1", status: "pending" as const },
      { id: "s2", title: "Step 2", status: "pending" as const, dependsOn: ["s1"] },
    ];
    const parent = store.createTask({
      sessionId: ses.id,
      title: "Plan Task",
      goal: "run plan",
      status: "running",
    });
    store.updateTask(parent.id, { plan: initialPlan });
    const run = store.createRun({ taskId: parent.id, executorKind: "builtin", agentId: "planner" });
    const emitted: Array<{ type: string; seq?: number }> = [];
    const scheduled: string[] = [];

    try {
      const prim = createPrimitives({
        store,
        inbox,
        sessionId: ses.id,
        taskId: parent.id,
        runId: run.id,
        stepNo: () => 1,
        scheduleTask: (id) => scheduled.push(id),
        onEvent: (type, _payload, seq) => emitted.push({ type, seq }),
      });

      // Inject failure inside commitStepCheckpoint -> neither child task nor plan update is persisted.
      const origCommit = store.commitStepCheckpoint.bind(store);
      store.commitStepCheckpoint = (() => {
        throw new Error("injected_checkpoint_failure");
      }) as typeof store.commitStepCheckpoint;

      await expect(
        prim.spawnBatch([{ title: "Step 1", goal: "do s1" }], {
          waitForJoin: true,
          plan: { steps: initialPlan, stepIds: ["s1"] },
        }),
      ).rejects.toThrow(/injected_checkpoint_failure/);

      expect(store.listTasks({ parentTaskId: parent.id })).toHaveLength(0);
      expect(store.getTaskOrThrow(parent.id).status).toBe("running");
      expect(store.getTaskOrThrow(parent.id).plan).toEqual(initialPlan);
      expect(scheduled).toHaveLength(0);

      // Restore and commit normally -> child created, plan updated with taskId+running, events in order.
      store.commitStepCheckpoint = origCommit;
      const children = await prim.spawnBatch([{ title: "Step 1", goal: "do s1" }], {
        waitForJoin: true,
        plan: { steps: initialPlan, stepIds: ["s1"] },
      });
      expect(children).toHaveLength(1);
      const updatedParent = store.getTaskOrThrow(parent.id);
      expect(updatedParent.status).toBe("sleeping");
      expect(updatedParent.plan).toEqual([
        { id: "s1", title: "Step 1", status: "running", taskId: children[0]!.id },
        { id: "s2", title: "Step 2", status: "pending", dependsOn: ["s1"] },
      ]);
      expect(emitted.map((e) => e.type)).toEqual(["plan.updated", "run.finished"]);
      expect(scheduled).toEqual([children[0]!.id]);
    } finally {
      db.close();
    }
  });
});
