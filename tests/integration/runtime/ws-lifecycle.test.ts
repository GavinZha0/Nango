import { waitFor } from "@nango/testkit/core";
import { fakeTurn, startFakeLlm } from "@nango/testkit/fake-llm";
import { startTestRuntime } from "@nango/testkit/runtime";
import { agentDef } from "@nango/testkit/seed";
import { describe, expect, it } from "vitest";

describe("L2 Runtime: WebSocket RPC lifecycle (dedupe, cancel, retry, reconnect catch-up)", () => {
  it("deduplicates retried run.start by clientRequestId and catches up missed events on reconnect", async () => {
    const llm = await startFakeLlm();
    const rt = await startTestRuntime({
      llm,
      agents: [agentDef({ id: "supervisor", role: "supervisor" })],
    });
    const admin = await rt.admin();
    const ws1 = await admin.ws();

    const { session } = await ws1.rpc<{ session: { id: string } }>({
      type: "session.create",
      activeAgentId: "supervisor",
    });
    await ws1.rpc({ type: "session.subscribe", sessionId: session.id });

    llm.enqueue(fakeTurn.text("Turn 1 answer"));
    const first = await ws1.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: session.id,
      goal: "Turn 1",
      clientRequestId: "req-dedupe-1",
    });
    const dup = await ws1.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: session.id,
      goal: "Turn 1",
      clientRequestId: "req-dedupe-1",
    });
    expect(dup.task.id).toBe(first.task.id);
    await ws1.waitForEvent("run.finished", (ev) => ev.taskId === first.task.id);
    expect(llm.requests).toHaveLength(1);

    const histAfterTurn1 = await admin.get<{ lastEventId: string | null }>(
      `/api/sessions/${session.id}/events`,
    );
    const cursor = histAfterTurn1.body.lastEventId;
    expect(cursor).toBeTruthy();
    await ws1.close();

    // Run Turn 2 from a second client while ws1 is offline.
    const ws2 = await admin.ws();
    await ws2.rpc({ type: "session.subscribe", sessionId: session.id });
    llm.enqueue(fakeTurn.text("Turn 2 missed answer"));
    const second = await ws2.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: session.id,
      goal: "Turn 2",
    });
    await ws2.waitForEvent("run.finished", (ev) => ev.taskId === second.task.id);
    await ws2.close();

    // Reconnect with afterEventId cursor: must receive Turn 2 events without replaying Turn 1.
    const wsReconnect = await admin.ws();
    const sub = await wsReconnect.rpc<{
      events?: Array<{ eventType: string; payload: unknown }>;
    }>({
      type: "session.subscribe",
      sessionId: session.id,
      afterEventId: cursor!,
    });
    const serialized = JSON.stringify(sub.events ?? []);
    expect(serialized).toContain("Turn 2 missed answer");
    expect(serialized).not.toContain("Turn 1 answer");
    await wsReconnect.close();
  });

  it("cancels an in-flight task via task.cancel and retries a failed task via task.retry", async () => {
    const llm = await startFakeLlm();
    const rt = await startTestRuntime({
      llm,
      agents: [agentDef({ id: "supervisor", role: "supervisor" })],
    });
    const admin = await rt.admin();
    const ws = await admin.ws();

    const { session } = await ws.rpc<{ session: { id: string } }>({
      type: "session.create",
      activeAgentId: "supervisor",
    });
    await ws.rpc({ type: "session.subscribe", sessionId: session.id });

    // 1. Cancel a slow in-flight run.
    llm.enqueue(fakeTurn.text("too slow", { delayMs: 2500 }));
    const slowRun = await ws.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: session.id,
      goal: "Slow task",
    });
    await waitFor(() => rt.runtime.kernel.store.getTask(slowRun.task.id)?.status === "running", {
      label: "slow task running",
    });
    await ws.rpc({ type: "task.cancel", taskId: slowRun.task.id });
    await rt.runtime.kernel.waitForIdle();
    expect(rt.runtime.kernel.store.getTaskOrThrow(slowRun.task.id).status).toBe("cancelled");

    // 2. Fail a run (400 is non-retryable by AI SDK), then retry via task.retry and verify attempt 2 succeeds.
    llm.enqueue(fakeTurn.error(400, "non-retryable error"), fakeTurn.text("Recovered on retry"));
    const failing = await ws.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: session.id,
      goal: "Flaky task",
    });
    await ws.waitForEvent("run.failed", (ev) => ev.taskId === failing.task.id);
    expect(rt.runtime.kernel.store.getTaskOrThrow(failing.task.id).status).toBe("failed");

    await ws.rpc({ type: "task.retry", taskId: failing.task.id });
    await ws.waitForEvent("run.finished", (ev) => ev.taskId === failing.task.id);
    const finalTask = rt.runtime.kernel.store.getTaskOrThrow(failing.task.id);
    expect(finalTask.status).toBe("completed");
    expect(finalTask.outcomeSummary).toContain("Recovered on retry");
    await ws.close();
  });

  it("injects steering mid-run and auto-runs queued follow-up after completion over WS", async () => {
    const llm = await startFakeLlm();
    const rt = await startTestRuntime({
      llm,
      agents: [agentDef({ id: "supervisor", role: "supervisor" })],
    });
    const admin = await rt.admin();
    const ws = await admin.ws();

    const { session } = await ws.rpc<{ session: { id: string } }>({
      type: "session.create",
      activeAgentId: "supervisor",
    });
    await ws.rpc({ type: "session.subscribe", sessionId: session.id });

    // Step 1 calls get_current_time (slow enough to queue steering + follow-up while active).
    llm.enqueue(
      fakeTurn.toolCall("get_current_time", {}),
      fakeTurn.text("Steered response", { delayMs: 250 }),
      fakeTurn.text("Follow-up response"),
    );

    const first = await ws.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: session.id,
      goal: "Initial request",
    });

    await ws.rpc({
      type: "steering.send",
      sessionId: session.id,
      text: "Focus on UTC timezone",
    });
    await ws.rpc({
      type: "followup.send",
      sessionId: session.id,
      text: "Now summarize the time",
    });

    await ws.waitForEvent("run.finished", (ev) => ev.taskId === first.task.id);
    // Follow-up triggers a second task on the same session automatically.
    await ws.waitForEvent("run.finished", (ev) => ev.taskId !== first.task.id);

    const allMsgs = JSON.stringify(llm.requests.map((r) => r.body.messages));
    expect(allMsgs).toContain("Focus on UTC timezone");
    expect(allMsgs).toContain("Now summarize the time");
    await ws.close();
  });
});
