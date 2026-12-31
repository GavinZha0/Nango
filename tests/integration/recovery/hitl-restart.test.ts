import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { waitFor } from "@nango/testkit/core";
import { fakeTurn, startFakeLlm } from "@nango/testkit/fake-llm";
import { startTestRuntime } from "@nango/testkit/runtime";
import { agentDef } from "@nango/testkit/seed";
import { describe, expect, it } from "vitest";

interface BoardResponse {
  items: Array<{
    task: { id: string; status: string };
    pendingInteractions: Array<{ id: string; status: string }>;
  }>;
}

describe("L2 Durability: HITL approval survives daemon restart", () => {
  it("suspends on write tool, survives full runtime restart, and executes after approval", async () => {
    const llm = await startFakeLlm();
    const targetRel = "hitl-approved.txt";
    llm.enqueue(
      fakeTurn.toolCall("write_file", { path: targetRel, content: "approved-after-restart" }),
      fakeTurn.text("Write completed after approval."),
    );

    const rt = await startTestRuntime({
      llm,
      agents: [agentDef({ id: "supervisor", role: "supervisor", allowWrites: false })],
    });

    const admin1 = await rt.admin();
    const ws1 = await admin1.ws();
    const { session } = await ws1.rpc<{ session: { id: string } }>({
      type: "session.create",
      activeAgentId: "supervisor",
    });
    await ws1.rpc({ type: "session.subscribe", sessionId: session.id });

    const started = await ws1.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: session.id,
      goal: "Create a report file",
    });

    const requested = await ws1.waitForEvent(
      "interaction.requested",
      (ev) => ev.taskId === started.task.id,
    );
    const interactionId =
      requested.type === "interaction.requested" ? requested.payload.interactionId : "";
    expect(interactionId).toBeTruthy();

    await waitFor(
      async () => {
        const res = await admin1.get<BoardResponse>(`/api/board?sessionId=${session.id}`);
        return res.body.items.some(
          (item) => item.task.id === started.task.id && item.task.status === "waiting_interaction",
        );
      },
      { label: "task waiting for approval" },
    );
    expect(existsSync(join(rt.root.spaceDir, targetRel))).toBe(false);

    // Full daemon stop + clean restart on the same data/space root (zero in-memory state).
    await rt.restart();

    const admin2 = await rt.admin();
    const ws2 = await admin2.ws();
    await ws2.rpc({ type: "session.subscribe", sessionId: session.id });

    const boardBefore = await admin2.get<BoardResponse>(`/api/board?sessionId=${session.id}`);
    expect(boardBefore.status).toBe(200);
    const pendingIds = boardBefore.body.items.flatMap((b) =>
      b.pendingInteractions.filter((i) => i.status === "pending").map((i) => i.id),
    );
    expect(pendingIds).toContain(interactionId);

    await ws2.rpc({
      type: "interaction.resolve",
      interactionId,
      decision: { approved: true },
    });

    const completed = await ws2.waitForEvent("run.finished", (ev) => ev.taskId === started.task.id);
    expect(completed.type === "run.finished" && completed.payload.status).toBe("completed");
    expect(readFileSync(join(rt.root.spaceDir, targetRel), "utf8")).toBe("approved-after-restart");
  });

  it("does not execute write tool when pending approval is denied", async () => {
    const llm = await startFakeLlm();
    const targetRel = "hitl-denied.txt";
    llm.enqueue(
      fakeTurn.toolCall("write_file", { path: targetRel, content: "should-not-exist" }),
      fakeTurn.text("Understood, write cancelled."),
    );

    const rt = await startTestRuntime({
      llm,
      agents: [agentDef({ id: "supervisor", role: "supervisor", allowWrites: false })],
    });

    const admin = await rt.admin();
    const ws = await admin.ws();
    const { session } = await ws.rpc<{ session: { id: string } }>({
      type: "session.create",
      activeAgentId: "supervisor",
    });
    await ws.rpc({ type: "session.subscribe", sessionId: session.id });

    const started = await ws.rpc<{ task: { id: string } }>({
      type: "run.start",
      sessionId: session.id,
      goal: "Attempt blocked write",
    });

    const requested = await ws.waitForEvent(
      "interaction.requested",
      (ev) => ev.taskId === started.task.id,
    );
    const interactionId =
      requested.type === "interaction.requested" ? requested.payload.interactionId : "";
    await waitFor(
      async () => {
        const res = await admin.get<BoardResponse>(`/api/board?sessionId=${session.id}`);
        return res.body.items.some(
          (item) => item.task.id === started.task.id && item.task.status === "waiting_interaction",
        );
      },
      { label: "task waiting for denial" },
    );

    await ws.rpc({
      type: "interaction.resolve",
      interactionId,
      decision: { approved: false, reason: "Denied by test" },
    });

    await ws.waitForEvent(
      "run.finished",
      (ev) =>
        ev.taskId === started.task.id &&
        ev.type === "run.finished" &&
        ev.payload.status === "completed",
    );
    expect(existsSync(join(rt.root.spaceDir, targetRel))).toBe(false);
  });
});
